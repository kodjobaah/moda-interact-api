import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { type BillingOperation, type PrismaClient } from "@prisma/client";
import { StripeBillingClient } from "../../../../src/billing/stripe/client.js";
import {
  StripeBillingEvidence,
  type StripeEvent,
} from "../../../../src/billing/stripe/webhook-evidence.js";
import {
  createStripeBillingWebhookRoute,
  STRIPE_WEBHOOK_PATH,
  verifyStripeSignature,
} from "../../../../src/billing/stripe/webhook-route.js";

const config = {
  secretKey: "sk_test_fixture",
  webhookSecret: "whsec_fixture",
  subscriptionProductId: "prod_fixture",
};
const createdAt = new Date();
const reference = "cs_test_fixture";
const quote = {
  id: "op_fixture",
  shopId: "shop_fixture",
  kind: "ONE_TIME_CHARGE",
  state: "AWAITING_CONFIRMATION",
  providerReference: reference,
  quotedAmountMinor: 500,
  quotedCurrency: "USD",
  createdAt,
  merchantPricingPlan: null,
} as unknown as BillingOperation;

const body = {
  name: "Bronze",
  price: "5.00",
  return_url:
    "https://merchant.example/wp-admin/admin.php?moda_billing_return=1&operation=op_fixture",
};
const hosted = `https://checkout.stripe.com/c/pay/${reference}#fixture`;

function event(type: string, object: StripeEvent["object"]): StripeEvent {
  return { id: "evt_fixture", type, liveMode: false, date: createdAt, object };
}

function evidenceFor(operation: BillingOperation, stripe: StripeBillingClient) {
  return new StripeBillingEvidence(
    {
      billingOperation: {
        findUnique: async () => operation,
      },
    } as unknown as Pick<PrismaClient, "billingOperation">,
    stripe,
  );
}

test("the Stripe route authenticates a delivery and acknowledges retries against the original receipt", async () => {
  let stored: { id: string; providerContractId: string } | undefined;
  let webhookSecret = config.webhookSecret;
  const route = createStripeBillingWebhookRoute({
    resolveConfiguration: async () => ({ ...config, webhookSecret }),
    logger: { info() {}, warn() {} } as Parameters<
      typeof createStripeBillingWebhookRoute
    >[0]["logger"],
    prisma: {
      billingOperation: { findUnique: async () => quote },
      wooCommerceBillingWebhookReceipt: {
        create: async ({
          data,
        }: {
          data: { providerContractId: string; payloadSha256: Buffer };
        }) => {
          if (stored) {
            throw {
              code: "P2002",
              meta: { target: ["topic", "payloadSha256"] },
            };
          }
          assert.equal(data.payloadSha256.length, 32);
          stored = {
            id: "receipt_fixture",
            providerContractId: data.providerContractId,
          };
          return stored;
        },
        findUnique: async () => stored,
      },
    } as unknown as PrismaClient,
  });
  const timestamp = Math.floor(Date.now() / 1000);
  const payload = JSON.stringify({
    id: "evt_fixture",
    livemode: false,
    type: "checkout.session.completed",
    created: timestamp,
    data: {
      object: {
        id: reference,
        metadata: { moda_billing_operation: quote.id },
        client_reference_id: quote.id,
        mode: "payment",
        status: "complete",
        payment_status: "paid",
        amount_total: 500,
        currency: "usd",
        payment_intent: "pi_fixture",
      },
    },
  });
  const digest = createHmac("sha256", config.webhookSecret)
    .update(`${timestamp}.${payload}`)
    .digest("hex");
  const deliver = async (signature: string) => {
    const request = Object.assign(new PassThrough(), {
      method: "POST",
      url: STRIPE_WEBHOOK_PATH,
      rawHeaders: ["Stripe-Signature", signature],
      headers: {},
    }) as unknown as IncomingMessage;
    let status: number | undefined;
    const response = {
      headersSent: false,
      destroyed: false,
      writeHead(code: number) {
        status = code;
        return this;
      },
      end() {},
    } as unknown as ServerResponse;
    request.push(payload);
    request.push(null);
    assert.equal(await route.handle(request, response), true);
    return status;
  };
  assert.equal(await deliver(`t=${timestamp},v1=${"0".repeat(64)}`), 401);
  assert.equal(stored, undefined);
  assert.equal(await deliver(`t=${timestamp},v1=${digest}`), 204);
  assert.equal(await deliver(`t=${timestamp},v1=${digest}`), 204);
  webhookSecret = "whsec_rotated_fixture";
  assert.equal(await deliver(`t=${timestamp},v1=${digest}`), 401);
  const rotatedDigest = createHmac("sha256", webhookSecret)
    .update(`${timestamp}.${payload}`)
    .digest("hex");
  assert.equal(await deliver(`t=${timestamp},v1=${rotatedDigest}`), 204);
  assert.deepEqual(stored, {
    id: "receipt_fixture",
    providerContractId: reference,
  });
});

test("creates a Stripe-hosted top-up using the stored quote and operation id", async () => {
  const stripe = new StripeBillingClient(config, async (url, init) => {
    assert.equal(url, "https://api.stripe.com/v1/checkout/sessions");
    assert.equal(
      new Headers(init?.headers).get("idempotency-key"),
      "moda:op_fixture:checkout",
    );
    const fields = init?.body as URLSearchParams;
    assert.equal(fields.get("line_items[0][price_data][unit_amount]"), "500");
    assert.equal(fields.get("metadata[moda_billing_operation]"), quote.id);
    assert.equal(
      fields.get("payment_intent_data[metadata][moda_billing_operation]"),
      quote.id,
    );
    assert.equal(fields.get("success_url"), body.return_url);
    assert.equal(
      fields.get("cancel_url"),
      "https://merchant.example/wp-admin/admin.php",
    );
    return Response.json({ id: reference, livemode: false, url: hosted });
  });
  assert.deepEqual(await stripe.createCharge(body, quote), {
    id: reference,
    confirmation_url: hosted,
  });
});

test("verifies the exact Stripe bytes and timestamp and accepts rotated signatures", () => {
  const payload = Buffer.from('{"id":"evt_fixture"}');
  const timestamp = Math.floor(Date.now() / 1000);
  const digest = createHmac("sha256", config.webhookSecret)
    .update(`${timestamp}.`)
    .update(payload)
    .digest("hex");
  const header = `t=${timestamp},v1=${"0".repeat(64)},v1=${digest}`;
  assert.ok(
    verifyStripeSignature(
      payload,
      header,
      config.webhookSecret,
      timestamp * 1000,
    ),
  );
  assert.ok(
    !verifyStripeSignature(
      Buffer.concat([payload, Buffer.from(" ")]),
      header,
      config.webhookSecret,
    ),
  );
  assert.ok(
    !verifyStripeSignature(
      payload,
      header,
      config.webhookSecret,
      (timestamp + 301) * 1000,
    ),
  );
  assert.ok(
    !verifyStripeSignature(
      payload,
      `${header},t=${timestamp}`,
      config.webhookSecret,
    ),
  );
});

test("top-up fulfillment requires a completed paid checkout matching the original quote", async () => {
  const evidence = evidenceFor(quote, new StripeBillingClient(config));
  const session = {
    id: reference,
    metadata: { moda_billing_operation: quote.id },
    client_reference_id: quote.id,
    mode: "payment",
    status: "complete",
    payment_intent: "pi_fixture",
    amount_total: 500,
    currency: "usd",
  };
  assert.equal(
    await evidence.normalize(
      event("checkout.session.completed", {
        ...session,
        payment_status: "unpaid",
      }),
    ),
    null,
  );
  await assert.rejects(
    evidence.normalize(
      event("checkout.session.completed", {
        ...session,
        amount_total: 499,
        payment_status: "paid",
      }),
    ),
    /stripe_checkout_quote_mismatch/,
  );
  assert.deepEqual(
    await evidence.normalize(
      event("checkout.session.completed", {
        ...session,
        payment_status: "paid",
      }),
    ),
    {
      topic: "saas_billing_contract.activated",
      providerContractId: reference,
      normalizedPayload: {
        charge: {
          id: reference,
          status: "active",
          stripe_payment: {
            paymentIntentId: "pi_fixture",
            amountMinor: 500,
            currency: "usd",
          },
        },
      },
    },
  );
  assert.equal(
    (
      await evidence.normalize(
        event("checkout.session.expired", {
          ...session,
          status: "expired",
          payment_status: "unpaid",
        }),
      )
    )?.topic,
    "saas_billing_contract.canceled",
  );
});

test("top-up refund evidence links the refunded Stripe payment to its original purchase", async () => {
  const stripe = new StripeBillingClient(config, async (url) => {
    assert.equal(
      new URL(String(url)).pathname,
      "/v1/payment_intents/pi_fixture",
    );
    return Response.json({
      id: "pi_fixture",
      metadata: { moda_billing_operation: quote.id },
      latest_charge: "ch_fixture",
      status: "succeeded",
    });
  });
  const evidence = evidenceFor(quote, stripe);
  const charge = {
    id: "ch_fixture",
    payment_intent: "pi_fixture",
    amount: 500,
    amount_refunded: 500,
    currency: "usd",
  };

  assert.deepEqual(await evidence.normalize(event("charge.refunded", charge)), {
    topic: "saas_billing_contract.refunded",
    providerContractId: reference,
    normalizedPayload: {
      charge: {
        id: reference,
        status: "refunded",
        transactions: [
          {
            id: "ch_fixture",
            completed_at: createdAt.toISOString(),
            amount_refunded: "5.00",
          },
        ],
      },
    },
  });
  await assert.rejects(
    evidence.normalize(event("charge.refunded", { ...charge, id: "ch_other" })),
    /stripe_refund_evidence_invalid/,
  );
});

test("paid Stripe invoices project activation and renewal against the same checkout reference", async () => {
  const create = {
    ...quote,
    kind: "SUBSCRIPTION_CREATE",
    merchantPricingPlan: { displayName: "Starter" },
  } as BillingOperation;
  const stripe = new StripeBillingClient(config, async (url) => {
    assert.equal(url, "https://api.stripe.com/v1/subscriptions/sub_fixture");
    return Response.json({ metadata: { moda_billing_operation: create.id } });
  });
  const evidence = evidenceFor(create, stripe);
  const paidAt = Math.floor(createdAt.getTime() / 1000);
  const periodStart = paidAt - 3600;
  const periodEnd = periodStart + 31 * 86400;
  const invoice = {
    id: "in_fixture",
    subscription: "sub_fixture",
    status: "paid",
    paid: true,
    paid_out_of_band: false,
    currency: "usd",
    amount_paid: 500,
    status_transitions: { paid_at: paidAt },
    lines: {
      data: [
        {
          type: "subscription",
          proration: false,
          amount: 500,
          price: {
            id: "price_fixture",
            unit_amount: 500,
            currency: "usd",
            metadata: { moda_billing_operation: create.id },
          },
          period: { start: periodStart, end: periodEnd },
        },
      ],
    },
  };
  const activated = await evidence.normalize(
    event("invoice.paid", {
      ...invoice,
      billing_reason: "subscription_create",
    }),
  );
  assert.equal(activated?.topic, "saas_billing_contract.activated");
  assert.equal(activated?.providerContractId, reference);
  assert.equal(
    (activated?.normalizedPayload.subscription as Record<string, unknown>)
      .next_payment_date,
    new Date(periodEnd * 1000).toISOString(),
  );
  const renewed = await evidence.normalize(
    event("invoice.paid", { ...invoice, billing_reason: "subscription_cycle" }),
  );
  assert.equal(renewed?.topic, "saas_billing_contract.renewed");
  assert.equal(
    (renewed?.normalizedPayload.subscription as Record<string, unknown>)
      .coverage_start_date,
    new Date(periodStart * 1000).toISOString(),
  );
  assert.equal(
    await evidence.normalize(
      event("invoice.paid", {
        ...invoice,
        billing_reason: "subscription_update",
      }),
    ),
    null,
  );
  await assert.rejects(
    evidence.normalize(
      event("invoice.paid", {
        ...invoice,
        billing_reason: "subscription_create",
        paid_out_of_band: true,
      }),
    ),
    /stripe_invoice_payment_mismatch/,
  );
});

test("plan changes stay pending until Stripe applies the target price", async () => {
  const create = {
    ...quote,
    kind: "SUBSCRIPTION_CREATE",
  } as BillingOperation;
  const change = {
    ...quote,
    id: "op_switch",
    kind: "PLAN_SWITCH",
    quotedAmountMinor: 900,
    merchantPricingPlan: { displayName: "Growth" },
  } as BillingOperation;
  const stripe = new StripeBillingClient(config);
  const evidence = new StripeBillingEvidence(
    {
      billingOperation: {
        findUnique: async ({ where }: { where: { id: string } }) =>
          where.id === create.id ? create : change,
      },
    } as unknown as Pick<PrismaClient, "billingOperation">,
    stripe,
  );
  const periodEnd = Math.floor(createdAt.getTime() / 1000) + 86400;
  const subscription = {
    id: "sub_fixture",
    metadata: { moda_billing_operation: create.id },
    status: "active",
    current_period_end: periodEnd,
    items: {
      data: [
        {
          price: {
            id: "price_fixture",
            unit_amount: 900,
            currency: "usd",
            metadata: { moda_billing_operation: change.id },
          },
        },
      ],
    },
  };
  const pending = {
    ...event("customer.subscription.updated", {
      ...subscription,
      pending_update: { expires_at: periodEnd },
    }),
    previousAttributes: { items: {} },
  };
  assert.equal(await evidence.normalize(pending), null);
  const changed = await evidence.normalize(
    event("customer.subscription.pending_update_applied", subscription),
  );
  assert.equal(changed?.topic, "saas_billing_contract.updated");
  assert.equal(
    (changed?.normalizedPayload.subscription as Record<string, unknown>).name,
    "Growth",
  );
  const canceled = await evidence.normalize(
    event("customer.subscription.updated", {
      ...subscription,
      cancel_at_period_end: true,
      cancel_at: periodEnd,
    }),
  );
  assert.equal(canceled?.topic, "saas_billing_contract.canceled");
  const ended = await evidence.normalize(
    event("customer.subscription.deleted", {
      ...subscription,
      ended_at: periodEnd,
    }),
  );
  assert.equal(ended?.topic, "saas_billing_contract.prepaid_term_ended");
});
