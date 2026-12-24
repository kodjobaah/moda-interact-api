import assert from "node:assert/strict";
import test from "node:test";
import type { PrismaClient } from "@prisma/client";
import { StripeTopUpCheckoutService } from "../../../../src/billing/stripe/top-up-checkout.js";

const principal = {
  shopId: "woo-shop",
  installationId: "installation",
  credentialVersion: 1,
  canonicalSiteUrl: "https://shop.example",
};
const reference = "cs_test_session";
const purchaseId = "purchase";
const operation = {
  id: "operation",
  providerReference: reference,
  quotedAmountMinor: 4400,
  quotedCurrency: "USD",
  state: "AWAITING_CONFIRMATION",
};
const checkoutUrl = "https://checkout.stripe.com/c/pay/session";
const stripeSession = {
  id: reference,
  mode: "payment",
  client_reference_id: operation.id,
  metadata: { moda_billing_operation: operation.id },
  amount_total: 4400,
  currency: "usd",
  status: "open",
  payment_status: "unpaid",
  url: checkoutUrl,
};

function fixture(evidence = stripeSession) {
  let expirations = 0;
  const writes: Array<{ data: unknown }> = [];
  const transaction = {
    $queryRaw: async () => [{ id: principal.shopId }],
    shop: {
      findUnique: async () => ({
        id: principal.shopId,
        domain: principal.canonicalSiteUrl,
        platform: "WOOCOMMERCE",
        shopifyShopId: null,
        onboardingCompleted: true,
        status: "ACTIVE",
      }),
    },
    wooCommerceInstallation: {
      findUnique: async () => ({
        id: principal.installationId,
        shopId: principal.shopId,
        canonicalSiteUrl: principal.canonicalSiteUrl,
        credentialVersion: 1,
        status: "ACTIVE",
        revokedAt: null,
      }),
    },
    billingOperation: {
      findFirst: async ({
        where,
      }: {
        where: { shopId: string; recoveryCreditPurchaseId: string };
      }) =>
        where.shopId === principal.shopId &&
        where.recoveryCreditPurchaseId === purchaseId
          ? operation
          : null,
      updateMany: async (query: { data: unknown }) => {
        writes.push(query);
        return { count: 1 };
      },
    },
  };
  const database = {
    $transaction: (run: (tx: typeof transaction) => unknown) =>
      run(transaction),
  } as unknown as Pick<PrismaClient, "$transaction">;
  const service = new StripeTopUpCheckoutService(database, async () => ({
    retrieveCheckout: async () => evidence,
    expireCheckout: async () => {
      expirations++;
      return { ...evidence, status: "expired", url: null };
    },
  }));
  return { service, writes, expirations: () => expirations };
}

test("resuming an open top-up returns the same checkout with no new charge or state change", async () => {
  const { service, writes, expirations } = fixture();
  assert.deepEqual(await service.checkout(principal, purchaseId, false), {
    schemaVersion: 1,
    purchaseId,
    state: "OPEN",
    checkoutUrl,
  });
  assert.equal(expirations(), 0);
  assert.deepEqual(writes, []);
});

test("cancellation releases the pack only after Stripe verifies expiration", async () => {
  const { service, writes, expirations } = fixture();
  assert.equal(
    (await service.checkout(principal, purchaseId, true)).state,
    "EXPIRED",
  );
  assert.equal(expirations(), 1);
  assert.deepEqual(writes[0]?.data, {
    state: "FAILED",
    lastErrorCode: "WOO_CHARGE_CANCELED_BEFORE_ACTIVATION",
  });
});

test("an already completed session cannot be canceled or reset", async () => {
  const { service, writes, expirations } = fixture({
    ...stripeSession,
    status: "complete",
    payment_status: "paid",
  });
  assert.equal(
    (await service.checkout(principal, purchaseId, true)).state,
    "COMPLETE",
  );
  assert.equal(expirations(), 0);
  assert.deepEqual(writes, []);
});

test("a mismatched provider session or purchase ID cannot release a pack", async () => {
  const { service, writes, expirations } = fixture({
    ...stripeSession,
    client_reference_id: "different-operation",
  });
  await assert.rejects(
    service.checkout(principal, purchaseId, true),
    /billing_provider_outcome_unknown/,
  );
  await assert.rejects(
    service.checkout(principal, "different-purchase", false),
    /top_up_purchase_unavailable/,
  );
  assert.equal(expirations(), 0);
  assert.deepEqual(writes, []);
});
