import type { BillingOperation, PrismaClient } from "@prisma/client";
import type {
  WooBillingWebhookPayload,
  WooBillingWebhookTopic,
} from "../../woocommerce/billing/webhooks/webhook-payload.js";
import {
  isStripeCheckoutId,
  onlySubscriptionItem,
  stripeId,
  stripeObject,
  stripeOperationId,
  type StripeBillingClient,
  type StripeObject,
} from "./client.js";

export interface StripeEvent {
  id: string;
  type: string;
  liveMode: boolean;
  date: Date;
  object: StripeObject;
  previousAttributes?: StripeObject;
}

type QuotedOperation = BillingOperation & {
  merchantPricingPlan: { displayName: string } | null;
};

export class StripeBillingEvidence {
  constructor(
    private readonly database: Pick<PrismaClient, "billingOperation">,
    private readonly stripe: StripeBillingClient,
  ) {}

  async normalize(
    event: StripeEvent,
  ): Promise<WooBillingWebhookPayload | null> {
    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded":
      case "checkout.session.expired":
        return this.checkout(event);
      case "invoice.paid":
      case "invoice.payment_failed":
      case "invoice.voided":
        return this.invoice(event);
      case "customer.subscription.updated":
      case "customer.subscription.pending_update_applied":
      case "customer.subscription.deleted":
        return this.subscriptionChange(event);
      case "charge.refunded":
        return this.refund(event);
      default:
        return null;
    }
  }

  private async refund(
    event: StripeEvent,
  ): Promise<WooBillingWebhookPayload | null> {
    const charge = event.object;
    if (charge.invoice || !charge.payment_intent) return null;
    const intent = await this.stripe.retrievePaymentIntent(
      charge.payment_intent,
    );
    const id = stripeOperationId(intent.metadata);
    if (!id) return null;
    const operation = await this.readOperation(id);
    if (!operation) return null;
    if (
      operation.kind !== "ONE_TIME_CHARGE" ||
      !isStripeCheckoutId(operation.providerReference) ||
      !quoteMatches(operation, charge.amount, charge.currency) ||
      intent.latest_charge !== charge.id ||
      intent.status !== "succeeded" ||
      typeof charge.amount_refunded !== "number" ||
      !Number.isSafeInteger(charge.amount_refunded) ||
      charge.amount_refunded <= 0 ||
      charge.amount_refunded > operation.quotedAmountMinor!
    )
      throw new Error("stripe_refund_evidence_invalid");
    return receipt(
      "saas_billing_contract.refunded",
      operation.providerReference,
      "charge",
      {
        status: "refunded",
        transactions: [
          {
            id: stripeId(charge.id, "ch"),
            completed_at: event.date.toISOString(),
            amount_refunded: (charge.amount_refunded / 100).toFixed(2),
          },
        ],
      },
    );
  }

  private async checkout(
    event: StripeEvent,
  ): Promise<WooBillingWebhookPayload | null> {
    const session = event.object;
    const operationId = stripeOperationId(session.metadata);
    if (!operationId) return null;
    if (
      !isStripeCheckoutId(session.id) ||
      session.client_reference_id !== operationId
    )
      throw new Error("stripe_checkout_identity_invalid");
    const kind =
      session.mode === "subscription"
        ? "SUBSCRIPTION_CREATE"
        : "ONE_TIME_CHARGE";
    const operation = await this.readOperation(operationId);
    if (!operation) return null;
    if (
      operation.kind !== kind ||
      !quoteMatches(operation, session.amount_total, session.currency)
    )
      throw new Error("stripe_checkout_quote_mismatch");
    if (event.type === "checkout.session.expired") {
      if (session.status !== "expired")
        throw new Error("stripe_checkout_status_invalid");
      const bound = await this.bindCheckout(operation, session.id);
      if (kind === "SUBSCRIPTION_CREATE") {
        await this.failOperation(bound.id, "STRIPE_CHECKOUT_EXPIRED");
        return null;
      }
      return receipt("saas_billing_contract.canceled", session.id, "charge", {
        status: "canceled",
      });
    }
    if (session.status !== "complete" || session.payment_status !== "paid")
      return null;
    await this.bindCheckout(operation, session.id);
    if (kind === "SUBSCRIPTION_CREATE") return null;
    return receipt("saas_billing_contract.activated", session.id, "charge", {
      status: "active",
      stripe_payment: {
        paymentIntentId: stripeId(session.payment_intent, "pi"),
        amountMinor: session.amount_total,
        currency: session.currency,
      },
    });
  }

  private async invoice(
    event: StripeEvent,
  ): Promise<WooBillingWebhookPayload | null> {
    const invoice = event.object;
    const reason = invoice.billing_reason;
    if (
      !invoice.subscription ||
      (reason !== "subscription_create" &&
        reason !== "subscription_cycle" &&
        reason !== "subscription_update")
    )
      return null;
    const subscription = await this.stripe.retrieveSubscription(
      invoice.subscription,
    );
    const create = await this.findSubscriptionOperation(subscription);
    if (!create) return null;
    const reference = create.providerReference!;
    if (
      event.type === "invoice.payment_failed" &&
      reason === "subscription_cycle"
    ) {
      if (
        subscription.latest_invoice !== invoice.id ||
        subscription.status === "active"
      )
        return null;
      return receipt(
        "saas_billing_contract.paused",
        reference,
        "subscription",
        {
          status: "paused",
          billing_intents: [
            {
              id: stripeId(invoice.id, "in"),
              status: "failed",
              updated_at: event.date.toISOString(),
            },
          ],
        },
      );
    }
    if (event.type !== "invoice.paid" && event.type !== "invoice.voided")
      return null;
    // Stripe keeps the old price in place until a pending update has been paid.
    // Read the applied price from the subscription update, including zero-invoice switches.
    if (event.type === "invoice.paid" && reason === "subscription_update")
      return null;
    const line = recurringInvoiceLine(
      invoice,
      reason === "subscription_update",
    );
    if (!line) return null;
    const snapshotPrice = stripeObject(line.price);
    const price = stripeOperationId(snapshotPrice.metadata)
      ? snapshotPrice
      : await this.stripe.retrievePrice(snapshotPrice.id);
    const operationId = stripeOperationId(price.metadata);
    if (!operationId) return null;
    const operation =
      operationId === create.id
        ? create
        : await this.readOperation(operationId);
    if (
      !operation ||
      operation.providerReference !== reference ||
      operation.shopId !== create.shopId ||
      (operation.kind !== "SUBSCRIPTION_CREATE" &&
        operation.kind !== "PLAN_SWITCH") ||
      !operation.merchantPricingPlan ||
      !quoteMatches(operation, price.unit_amount, price.currency)
    )
      throw new Error("stripe_invoice_quote_mismatch");
    if (event.type === "invoice.voided") {
      if (operation.kind === "PLAN_SWITCH" && reason === "subscription_update")
        await this.failOperation(operation.id, "STRIPE_SWITCH_INVOICE_VOIDED");
      return null;
    }
    if (
      invoice.status !== "paid" ||
      invoice.paid !== true ||
      invoice.paid_out_of_band === true ||
      invoice.currency !== operation.quotedCurrency?.toLowerCase() ||
      (reason === "subscription_create" &&
        (!quoteMatches(create, invoice.amount_paid, invoice.currency) ||
          operation.id !== create.id))
    )
      throw new Error("stripe_invoice_payment_mismatch");
    if (operation.state === "INITIATING")
      throw new Error("stripe_operation_not_ready");
    const period = stripeObject(line.period);
    const coverageStart = unixDate(period.start);
    const coverage = unixDate(period.end);
    if (coverageStart >= coverage)
      throw new Error("stripe_invoice_period_invalid");
    const paid = unixDate(stripeObject(invoice.status_transitions).paid_at);
    const observed = new Date(
      Math.max(paid.getTime() + 1, operation.createdAt.getTime()),
    );
    const id = stripeId(invoice.id, "in");
    const topic =
      reason === "subscription_create"
        ? "saas_billing_contract.activated"
        : "saas_billing_contract.renewed";
    return receipt(topic, reference, "subscription", {
      status: "active",
      name: operation.merchantPricingPlan.displayName,
      price: (operation.quotedAmountMinor! / 100).toFixed(2),
      coverage_start_date: coverageStart.toISOString(),
      next_payment_date: coverage.toISOString(),
      date_modified: observed.toISOString(),
      billing_intents: [
        { id, status: "completed", updated_at: observed.toISOString() },
      ],
      transactions: [
        { id, billing_intent_id: id, completed_at: observed.toISOString() },
      ],
    });
  }

  private async subscriptionChange(
    event: StripeEvent,
  ): Promise<WooBillingWebhookPayload | null> {
    const subscription = event.object;
    const ended = event.type === "customer.subscription.deleted";
    const canceling = subscription.cancel_at_period_end === true;
    if (
      !ended &&
      !canceling &&
      event.type !== "customer.subscription.pending_update_applied" &&
      !event.previousAttributes?.items &&
      !event.previousAttributes?.plan
    )
      return null;
    const operation = await this.findSubscriptionOperation(subscription);
    if (!operation) return null;
    if (!ended && !canceling) return this.switchEvidence(event, operation);
    const termEnd = unixDate(
      ended
        ? subscription.ended_at
        : (subscription.cancel_at ?? subscription.current_period_end),
    );
    return receipt(
      ended
        ? "saas_billing_contract.prepaid_term_ended"
        : "saas_billing_contract.canceled",
      operation.providerReference!,
      "subscription",
      {
        status: "canceled",
        end_date: termEnd.toISOString(),
        date_modified: event.date.toISOString(),
      },
    );
  }

  private async switchEvidence(
    event: StripeEvent,
    create: QuotedOperation,
  ): Promise<WooBillingWebhookPayload | null> {
    const subscription = event.object;
    if (subscription.status !== "active" || subscription.pending_update)
      return null;
    const price = stripeObject(onlySubscriptionItem(subscription).price);
    const operationId = stripeOperationId(price.metadata);
    if (!operationId || operationId === create.id) return null;
    const operation = await this.readOperation(operationId);
    if (
      !operation ||
      operation.kind !== "PLAN_SWITCH" ||
      operation.shopId !== create.shopId ||
      operation.providerReference !== create.providerReference ||
      !operation.merchantPricingPlan ||
      !quoteMatches(operation, price.unit_amount, price.currency)
    )
      throw new Error("stripe_switch_quote_mismatch");
    if (operation.state === "INITIATING")
      throw new Error("stripe_operation_not_ready");
    if (operation.state === "CONFIRMED" || operation.state === "FAILED")
      return null;
    const observed = new Date(
      Math.max(event.date.getTime() + 2, operation.createdAt.getTime()),
    );
    return receipt(
      "saas_billing_contract.updated",
      create.providerReference!,
      "subscription",
      {
        status: "active",
        name: operation.merchantPricingPlan.displayName,
        price: (operation.quotedAmountMinor! / 100).toFixed(2),
        next_payment_date: unixDate(
          subscription.current_period_end,
        ).toISOString(),
        date_modified: observed.toISOString(),
      },
    );
  }

  private async findSubscriptionOperation(
    subscription: StripeObject,
  ): Promise<QuotedOperation | null> {
    const id = stripeOperationId(subscription.metadata);
    if (!id) return null;
    const operation = await this.readOperation(id);
    if (!operation) return null;
    if (operation.kind !== "SUBSCRIPTION_CREATE")
      throw new Error("stripe_subscription_operation_invalid");
    if (!isStripeCheckoutId(operation.providerReference))
      throw new Error("stripe_checkout_not_ready");
    return operation;
  }

  private async bindCheckout(
    operation: QuotedOperation,
    checkoutId: string,
  ): Promise<QuotedOperation> {
    if (operation.providerReference === checkoutId) return operation;
    if (operation.providerReference)
      throw new Error("stripe_checkout_reference_mismatch");
    const stale = new Date(Date.now() - 60_000);
    const changed = await this.database.billingOperation.updateMany({
      where: {
        id: operation.id,
        providerReference: null,
        OR: [
          { state: "OUTCOME_UNKNOWN" },
          { state: "INITIATING", updatedAt: { lt: stale } },
        ],
      },
      data: { providerReference: checkoutId, state: "OUTCOME_UNKNOWN" },
    });
    if (!changed.count) throw new Error("stripe_checkout_not_ready");
    return {
      ...operation,
      providerReference: checkoutId,
      state: "OUTCOME_UNKNOWN",
    };
  }

  private readOperation(id: string) {
    return this.database.billingOperation.findUnique({
      where: { id },
      include: { merchantPricingPlan: { select: { displayName: true } } },
    });
  }

  private async failOperation(id: string, code: string): Promise<void> {
    await this.database.billingOperation.updateMany({
      where: {
        id,
        state: { in: ["AWAITING_CONFIRMATION", "OUTCOME_UNKNOWN"] },
      },
      data: { state: "FAILED", lastErrorCode: code },
    });
  }
}

function receipt(
  topic: WooBillingWebhookTopic,
  reference: string,
  kind: "charge" | "subscription",
  fields: StripeObject,
): WooBillingWebhookPayload {
  return {
    topic,
    providerContractId: reference,
    normalizedPayload: { [kind]: { id: reference, ...fields } },
  };
}

function quoteMatches(
  operation: BillingOperation,
  amount: unknown,
  currency: unknown,
): boolean {
  return (
    Number.isSafeInteger(amount) &&
    amount === operation.quotedAmountMinor &&
    typeof currency === "string" &&
    currency === operation.quotedCurrency?.toLowerCase()
  );
}

function unixDate(value: unknown): Date {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new Error("stripe_billing_date_invalid");
  return new Date(value * 1000);
}

function recurringInvoiceLine(
  invoice: StripeObject,
  proration: boolean,
): StripeObject | null {
  const lines = stripeObject(invoice.lines);
  if (!Array.isArray(lines.data) || lines.has_more)
    throw new Error("stripe_invoice_lines_invalid");
  const candidates = lines.data
    .map(stripeObject)
    .filter(
      (line) =>
        (proration
          ? line.proration === true
          : line.type === "subscription" && line.proration === false) &&
        typeof line.amount === "number" &&
        line.amount >= 0 &&
        line.price,
    );
  if (candidates.length > 1) throw new Error("stripe_invoice_lines_ambiguous");
  return candidates[0] ?? null;
}
