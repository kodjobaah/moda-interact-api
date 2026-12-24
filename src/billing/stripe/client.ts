import type { BillingOperation } from "@prisma/client";
import {
  WooBillingProviderError,
  type WooChargeRequest,
  type WooSubscriptionRequest,
} from "../../woocommerce/billing/woo-billing-client.js";

export const STRIPE_CHECKOUT_ORIGIN = "https://checkout.stripe.com";
export const STRIPE_INVOICE_ORIGIN = "https://invoice.stripe.com";

export function isStripeCheckoutId(value: unknown): value is string {
  return (
    typeof value === "string" && /^cs_(test|live)_[A-Za-z0-9]+$/.test(value)
  );
}

export interface StripeBillingConfig {
  secretKey: string;
  webhookSecret: string;
  subscriptionProductId: string;
}

export type StripeObject = Record<string, unknown>;

const API_VERSION = "2024-06-20";
const OPERATION_METADATA = "moda_billing_operation";

export class StripeBillingClient {
  readonly environment: "sandbox" | "production";
  readonly confirmationOrigin = STRIPE_CHECKOUT_ORIGIN;
  readonly switchConfirmationOrigin = STRIPE_INVOICE_ORIGIN;
  readonly validateChargeId = isStripeCheckoutId;

  constructor(
    private readonly config: StripeBillingConfig,
    private readonly request = fetch,
  ) {
    this.environment = config.secretKey.includes("_live_")
      ? "production"
      : "sandbox";
  }

  get liveMode(): boolean {
    return this.environment === "production";
  }

  async createSubscription(
    body: WooSubscriptionRequest,
    operation: BillingOperation,
  ) {
    const priceId = await this.createRecurringPrice(operation);
    return this.createCheckout(body, operation, {
      mode: "subscription",
      "line_items[0][price]": priceId,
      "subscription_data[metadata][moda_billing_operation]": operation.id,
    });
  }

  createCharge(body: WooChargeRequest, operation: BillingOperation) {
    return this.createCheckout(body, operation, {
      mode: "payment",
      customer_creation: "always",
      "line_items[0][price_data][unit_amount]": String(
        operation.quotedAmountMinor,
      ),
      "line_items[0][price_data][currency]":
        operation.quotedCurrency!.toLowerCase(),
      "line_items[0][price_data][product_data][name]": body.name,
      "payment_intent_data[metadata][moda_billing_operation]": operation.id,
    });
  }

  async switchSubscription(
    reference: string,
    body: WooSubscriptionRequest,
    operation: BillingOperation,
  ) {
    const sub = await this.subscriptionForCheckout(reference);
    const item = onlySubscriptionItem(sub);
    const priceId = await this.createRecurringPrice(operation);
    const updated = await this.post(
      `/subscriptions/${stripeId(sub.id, "sub")}`,
      {
        "items[0][id]": stripeId(item.id, "si"),
        "items[0][price]": priceId,
        "items[0][quantity]": "1",
        payment_behavior: "pending_if_incomplete",
        proration_behavior: "always_invoice",
        "expand[0]": "latest_invoice",
      },
      `moda:${operation.id}:switch`,
    );
    if (
      !updated.pending_update &&
      stripeObject(onlySubscriptionItem(updated).price).id === priceId
    )
      return { id: reference, confirmation_url: body.return_url };
    const invoice = stripeObject(updated.latest_invoice);
    const url = providerUrl(invoice.hosted_invoice_url, STRIPE_INVOICE_ORIGIN);
    return { id: reference, confirmation_url: url };
  }

  async cancelSubscription(
    reference: string,
    operation: BillingOperation,
  ): Promise<void> {
    const sub = await this.subscriptionForCheckout(reference);
    const id = stripeId(sub.id, "sub");
    const result = await this.post(
      `/subscriptions/${id}`,
      {
        cancel_at_period_end: "true",
      },
      `moda:${operation.id}:cancel`,
    );
    if (result.id !== id || result.cancel_at_period_end !== true)
      throw invalidStripeResponse();
  }

  async retrieveCheckout(reference: string): Promise<StripeObject> {
    if (!isStripeCheckoutId(reference)) throw invalidStripeResponse();
    const result = await this.call(`/checkout/sessions/${reference}`);
    if (result.id !== reference || result.livemode !== this.liveMode)
      throw invalidStripeResponse();
    return result;
  }

  async expireCheckout(
    reference: string,
    operationId: string,
  ): Promise<StripeObject> {
    if (!isStripeCheckoutId(reference)) throw invalidStripeResponse();
    const result = await this.post(
      `/checkout/sessions/${reference}/expire`,
      {},
      `moda:${operationId}:expire-checkout`,
    );
    if (result.id !== reference || result.livemode !== this.liveMode)
      throw invalidStripeResponse();
    return result;
  }

  async retrieveSubscription(id: unknown): Promise<StripeObject> {
    return this.call(`/subscriptions/${stripeId(id, "sub")}`);
  }

  async retrievePrice(id: unknown): Promise<StripeObject> {
    return this.call(`/prices/${stripeId(id, "price")}`);
  }

  async retrievePaymentIntent(id: unknown): Promise<StripeObject> {
    return this.call(`/payment_intents/${stripeId(id, "pi")}`);
  }

  private async subscriptionForCheckout(
    reference: string,
  ): Promise<StripeObject> {
    const checkout = await this.retrieveCheckout(reference);
    if (checkout.mode !== "subscription" || checkout.status !== "complete")
      throw invalidStripeResponse();
    return this.retrieveSubscription(checkout.subscription);
  }

  private async createRecurringPrice(
    operation: BillingOperation,
  ): Promise<string> {
    const price = await this.post(
      "/prices",
      {
        unit_amount: String(operation.quotedAmountMinor),
        currency: operation.quotedCurrency!.toLowerCase(),
        product: this.config.subscriptionProductId,
        "recurring[interval]": "month",
        "metadata[moda_billing_operation]": operation.id,
      },
      `moda:${operation.id}:price`,
    );
    return stripeId(price.id, "price");
  }

  private async createCheckout(
    body: WooChargeRequest,
    operation: BillingOperation,
    params: Record<string, string>,
  ) {
    const cancelUrl = new URL(body.return_url);
    cancelUrl.searchParams.delete("moda_billing_return");
    cancelUrl.searchParams.delete("operation");
    const result = await this.post(
      "/checkout/sessions",
      {
        ...params,
        "line_items[0][quantity]": "1",
        "payment_method_types[0]": "card",
        client_reference_id: operation.id,
        "metadata[moda_billing_operation]": operation.id,
        success_url: body.return_url,
        cancel_url: cancelUrl.toString(),
        expires_at: String(
          Math.floor(operation.createdAt.getTime() / 1000) + 3600,
        ),
      },
      `moda:${operation.id}:checkout`,
    );
    if (!isStripeCheckoutId(result.id) || result.livemode !== this.liveMode)
      throw invalidStripeResponse();
    return {
      id: result.id,
      confirmation_url: providerUrl(result.url, STRIPE_CHECKOUT_ORIGIN),
    };
  }

  private post(
    path: string,
    params: Record<string, string>,
    idempotencyKey: string,
  ) {
    return this.call(path, params, idempotencyKey);
  }

  private async call(
    path: string,
    params?: Record<string, string>,
    idempotencyKey?: string,
  ) {
    let response: Response;
    try {
      response = await this.request(`https://api.stripe.com/v1${path}`, {
        method: params ? "POST" : "GET",
        headers: {
          authorization: `Bearer ${this.config.secretKey}`,
          "stripe-version": API_VERSION,
          ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
        },
        ...(params ? { body: new URLSearchParams(params) } : {}),
        redirect: "error",
        signal: AbortSignal.timeout(7000),
      });
    } catch {
      throw new WooBillingProviderError(
        "OUTCOME_UNKNOWN",
        "STRIPE_CONNECTION_FAILED",
      );
    }
    if (!response.ok) {
      const rejected = [400, 401, 403, 404].includes(response.status);
      throw new WooBillingProviderError(
        rejected ? "DEFINITE_REJECTION" : "OUTCOME_UNKNOWN",
        `STRIPE_HTTP_${response.status}`,
      );
    }
    return stripeObject(await response.json());
  }
}

export function stripeObject(value: unknown): StripeObject {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw invalidStripeResponse();
  return value as StripeObject;
}

export function stripeId(value: unknown, prefix: string): string {
  if (
    typeof value !== "string" ||
    !new RegExp(`^${prefix}_[A-Za-z0-9]+$`).test(value)
  )
    throw invalidStripeResponse();
  return value;
}

export function stripeOperationId(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const id = (value as StripeObject)[OPERATION_METADATA];
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id)
    ? id
    : null;
}

export function onlySubscriptionItem(subscription: StripeObject): StripeObject {
  const items = stripeObject(subscription.items);
  if (!Array.isArray(items.data) || items.data.length !== 1 || items.has_more)
    throw invalidStripeResponse();
  return stripeObject(items.data[0]);
}

function providerUrl(value: unknown, origin: string): string {
  if (typeof value !== "string") throw invalidStripeResponse();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalidStripeResponse();
  }
  if (
    url.origin !== origin ||
    url.username ||
    url.password ||
    value.length > 2048
  )
    throw invalidStripeResponse();
  return url.toString();
}

function invalidStripeResponse() {
  return new WooBillingProviderError(
    "OUTCOME_UNKNOWN",
    "STRIPE_RESPONSE_INVALID",
  );
}
