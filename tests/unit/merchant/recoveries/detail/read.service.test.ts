import assert from "node:assert/strict";
import test from "node:test";
import { MerchantRecoveryDetailService } from "../../../../../src/merchant/recoveries/detail/read.service.js";
import { RecoveryDetailIntegrityError } from "../../../../../src/merchant/recoveries/detail/contracts.js";

import { attempt, pendingFollowUp } from "./merchant-outreach.fixture.js";

const principal = {
  installationId: "inst_1",
  shopId: "shop_1",
  canonicalSiteUrl: "https://woo.example",
  credentialVersion: 3,
};
const at = new Date("2026-10-09T15:44:00.000Z");
const recovery = {
  id: "rec_1",
  shopId: principal.shopId,
  customerId: "customer_1",
  status: "COMPLETED",
  totalPrice: { toString: () => "89.99" },
  currency: "GBP",
  detectedAt: at,
  generation: 1,
  lastExternalActivityAt: at,
  checkoutToken: "checkout",
  admissionBlockReason: null,
  messageSentAt: null,
  engagedAt: null,
  completedAt: at,
  expiredAt: null,
  lineItems: [
    { title: "Shirt", variantTitle: "Blue", quantity: 2, price: "19.9500" },
  ],
  outreachAttempts: [
    attempt(
      1,
      { sentAt: new Date("2026-10-09T12:00:00.000Z") },
      {
        shopId: principal.shopId,
        recoveryId: "rec_1",
        conversationId: "conv_1",
        platform: "WOOCOMMERCE",
      },
    ),
    pendingFollowUp({
      shopId: principal.shopId,
      recoveryId: "rec_1",
      conversationId: "conv_1",
      platform: "WOOCOMMERCE",
    }),
  ],
  customer: { shopId: principal.shopId },
  checkoutContactSnapshot: {
    firstName: "Ada",
    lastName: "Lovelace",
    email: "ada@example.test",
  },
  conversation: {
    id: "conv_1",
    shopId: principal.shopId,
    customerId: "customer_1",
    checkoutRecoveryId: "rec_1",
    controlMode: "HUMAN",
    controlRevision: 3,
    type: "RECOVERY",
    inboundVersion: 0,
    lastInboundAt: null,
  },
};

function database(
  override: {
    shop?: Record<string, unknown> | null;
    installation?: Record<string, unknown> | null;
    recovery?: Record<string, unknown> | null;
    phones?: { phone: string; whatsappCanonicalPhone: string | null }[];
    earlierRows?: unknown[];
  } = {},
) {
  const calls: unknown[] = [];
  const tx = {
    shop: {
      findUnique: async () =>
        override.shop === undefined
          ? {
              id: principal.shopId,
              domain: principal.canonicalSiteUrl,
              platform: "WOOCOMMERCE",
              shopifyShopId: null,
              status: "ACTIVE",
              defaultTimeZone: "Europe/London",
            }
          : override.shop,
    },
    wooCommerceInstallation: {
      findUnique: async () =>
        override.installation === undefined
          ? {
              id: principal.installationId,
              shopId: principal.shopId,
              canonicalSiteUrl: principal.canonicalSiteUrl,
              status: "ACTIVE",
              revokedAt: null,
              credentialVersion: 3,
            }
          : override.installation,
    },
    backgroundRuntimeConfig: { findUnique: async () => null },
    usageReservation: {
      findMany: async () => {
        throw new Error("unexpected funding lookup for empty history");
      },
    },
    shopHumanMessagingRestriction: { findUnique: async () => null },
    conversationMessage: { findFirst: async () => null },
    customerPhone: { findMany: async () => override.phones ?? [] },
    recoveryOutreachAttempt: {
      findMany: async (arg: unknown) => {
        calls.push(arg);
        return [];
      },
    },
    checkoutRecovery: {
      findMany: async (arg: unknown) => {
        calls.push(arg);
        return override.earlierRows ?? [];
      },
      findFirst: async (arg: unknown) => {
        calls.push(arg);
        if ((arg as { where?: { generation?: unknown } }).where?.generation)
          return null;
        return override.recovery === undefined ? recovery : override.recovery;
      },
    },
  };
  const db = {
    $transaction: async (
      run: (transaction: typeof tx) => Promise<unknown>,
      options: unknown,
    ) => {
      calls.push(options);
      return run(tx);
    },
  };
  return { service: new MerchantRecoveryDetailService(db as never), calls };
}

test("opted-in summaries prefer the recovery recipient over the current customer phone", async () => {
  const { service } = database({
    phones: [
      { phone: "+447700900002", whatsappCanonicalPhone: "447700900002" },
    ],
  });
  const result = await service.summary(principal, "rec_1", false, true);
  assert.equal(result?.customer?.phone, "+447700900001");
});

test("a recovery without outreach displays the captured phone when available", async () => {
  const unsent = { ...recovery, outreachAttempts: [] };
  const phone = {
    phone: "+447700900002",
    whatsappCanonicalPhone: "447700900002",
  };
  const captured = database({
    recovery: {
      ...unsent,
      checkoutContactSnapshot: { ...recovery.checkoutContactSnapshot, phone: "+447700900003" },
    },
    phones: [phone],
  });
  const legacy = database({ recovery: { ...unsent, checkoutContactSnapshot: null }, phones: [phone] });
  assert.equal(
    (await captured.service.summary(principal, "rec_1", false, true))?.customer?.phone,
    "+447700900003",
  );
  assert.deepEqual(
    (await legacy.service.summary(principal, "rec_1", false, true))?.customer,
    { firstName: null, lastName: null, email: null, phone: null },
  );
});

test("summary reads existing recovery only through same-shop predicate and repeatable-read", async () => {
  const { service, calls } = database();
  const result = await service.summary(principal, "rec_1");
  assert.equal(result?.id, "rec_1");
  assert.equal(result?.timeZone, "Europe/London");
  assert.deepEqual(result?.customer, {
    firstName: "Ada",
    lastName: "Lovelace",
    email: "ada@example.test",
  });
  assert.deepEqual(result?.value, {
    amount: "89.99",
    currency: "GBP",
    incomplete: false,
  });
  assert.equal(result?.milestones.completedAt, at.toISOString());
  assert.equal(result?.conversation?.controlRevision, 3);
  assert.equal(result?.conversation?.controlMode, "HUMAN");
  assert.equal(result?.conversation?.lastInboundAt, null);
  assert.deepEqual(result?.conversation?.followUp, {
    sequence2Used: false,
    initiatedBy: null,
  });
  assert.equal(result?.humanMessagingAllowed, true);
  assert.equal(result?.basket.recoveryTotal.amount, "89.99");
  assert.equal(result?.basket.items[0]?.unitPrice?.amount, "19.9500");
  assert.equal(result?.basket.items[0]?.lineTotal, null);
  assert.equal(result?.basket.items[0]?.imageUrl, null);
  assert.deepEqual(calls[0], { isolationLevel: "RepeatableRead" });
  assert.deepEqual((calls[1] as { where: unknown }).where, {
    OR: [merchantVisibleWooRecovery, merchantCheckoutHistory],
    id: "rec_1",
    shopId: "shop_1",
  });
});

test("only opted-in installations get the reference for a local lookup when the email is missing", async () => {
  const { service } = database({
    recovery: { ...recovery, checkoutContactSnapshot: { ...recovery.checkoutContactSnapshot, email: null } },
  });
  assert.equal(
    (await service.summary(principal, "rec_1"))?.nativeCheckoutKey,
    undefined,
  );
  assert.equal(
    (await service.summary(principal, "rec_1", false, false, true))
      ?.nativeCheckoutKey,
    recovery.checkoutToken,
  );
  const saved = database();
  assert.equal(
    (await saved.service.summary(principal, "rec_1", false, false, true))
      ?.nativeCheckoutKey,
    undefined,
  );
});

test("missing and foreign resources return identical null; no customer email guessing", async () => {
  const { service } = database({ recovery: null });
  assert.equal(await service.summary(principal, "rec_1"), null);
  assert.equal(await service.summary(principal, "rec_9"), null);
  const noCustomer = database({
    recovery: {
      ...recovery,
      customerId: null,
      customer: null,
      conversation: null,
    },
  });
  assert.equal(
    (await noCustomer.service.summary(principal, "rec_1"))?.customer,
    null,
  );
  assert.deepEqual(
    (
      await noCustomer.service.messages(
        principal,
        "rec_1",
        new URLSearchParams(),
      )
    )?.items,
    [],
  );
  assert.deepEqual(
    (
      await noCustomer.service.related(
        principal,
        "rec_1",
        new URLSearchParams(),
      )
    )?.items,
    [],
  );
});

test("stale installation, foreign customer and foreign conversation fail closed", async () => {
  const stale = database({
    installation: {
      id: "inst_1",
      shopId: "shop_1",
      canonicalSiteUrl: "https://woo.example",
      status: "ACTIVE",
      revokedAt: null,
      credentialVersion: 2,
    },
  });
  await assert.rejects(
    stale.service.summary(principal, "rec_1"),
    RecoveryDetailIntegrityError,
  );
  const foreignCustomer = database({
    recovery: {
      ...recovery,
      customer: { ...recovery.customer, shopId: "other" },
    },
  });
  await assert.rejects(
    foreignCustomer.service.summary(principal, "rec_1"),
    RecoveryDetailIntegrityError,
  );
  const foreignConversation = database({
    recovery: {
      ...recovery,
      conversation: {
        ...recovery.conversation,
        shopId: "other",
      },
    },
  });
  await assert.rejects(
    foreignConversation.service.summary(principal, "rec_1"),
    RecoveryDetailIntegrityError,
  );
  const foreignConversationCustomer = database({
    recovery: {
      ...recovery,
      conversation: {
        ...recovery.conversation,
        shopId: null,
        customerId: "foreign_customer",
      },
    },
  });
  await assert.rejects(
    foreignConversationCustomer.service.summary(principal, "rec_1"),
    RecoveryDetailIntegrityError,
  );
});

test("outreach read scopes and bounds persisted attempt history within the existing ownership transaction", async () => {
  const { service, calls } = database();
  const result = await service.outreach(principal, "rec_1");
  assert.equal(result?.recoveryId, "rec_1");
  assert.equal(result?.initial.state, "MISSING");
  assert.equal(result?.followUp.state, "MISSING");
  assert.deepEqual(calls[0], { isolationLevel: "RepeatableRead" });
  const query = calls[2] as { where: unknown; take: number; orderBy: unknown };
  assert.deepEqual(query.where, {
    checkoutRecoveryId: "rec_1",
    checkoutRecovery: { shopId: "shop_1" },
  });
  assert.equal(query.take, 101);
  assert.deepEqual(query.orderBy, { sequence: "asc" });
  const absent = database({ recovery: null });
  assert.equal(await absent.service.outreach(principal, "rec_1"), null);
  assert.equal(absent.calls.length, 2);
});

test("delivery uses the same owner scope and repeatable read; missing/foreign never read attempt or credit evidence", async () => {
  const { service, calls } = database();
  const result = await service.delivery(principal, "rec_1");
  assert.equal(result?.recoveryId, "rec_1");
  assert.equal(result?.initial.state, "MISSING");
  assert.equal(result?.initial.additionalAttemptsRemaining, null);
  assert.deepEqual(calls[0], { isolationLevel: "RepeatableRead" });
  assert.deepEqual((calls[1] as { where: unknown }).where, {
    OR: [merchantVisibleWooRecovery, merchantCheckoutHistory],
    id: "rec_1",
    shopId: "shop_1",
  });
  assert.deepEqual((calls[2] as { where: unknown }).where, {
    checkoutRecoveryId: "rec_1",
    checkoutRecovery: { shopId: "shop_1" },
  });
  const absent = database({ recovery: null });
  assert.equal(await absent.service.delivery(principal, "rec_1"), null);
  assert.equal(absent.calls.length, 2);
  await assert.rejects(
    database({
      recovery: {
        ...recovery,
        conversation: { ...recovery.conversation, shopId: "foreign" },
      },
    }).service.delivery(principal, "rec_1"),
    RecoveryDetailIntegrityError,
  );
});
import {
  merchantCheckoutHistory,
  merchantVisibleWooRecovery,
} from "../../../../../src/merchant/recoveries/merchant-visibility.js";

test("earlier cycle history is scoped to the exact shop and checkout and keeps its own basket", async () => {
  const { service, calls } = database({
    recovery: { ...recovery, generation: 2 },
    earlierRows: [{
      ...recovery,
      id: "rec_previous",
      status: "CANCELLED",
      statusHistory: [{ reason: "CHECKOUT_RESUMED" }],
    }],
  });
  const result = await service.related(principal, "rec_1", new URLSearchParams(), true);
  assert.deepEqual((calls[2] as { where: unknown }).where, {
    shopId: principal.shopId,
    id: { not: "rec_1" },
    OR: [merchantVisibleWooRecovery, merchantCheckoutHistory],
    checkoutToken: recovery.checkoutToken,
    generation: { lt: 2 },
  });
  assert.equal(result?.items[0]?.cycle, 1);
  assert.equal(result?.items[0]?.basket?.items[0]?.title, "Shirt");
  assert.equal(result?.items[0]?.cancellationReason, "CHECKOUT_RESUMED");
  assert.equal(Object.hasOwn(result?.items[0] ?? {}, "checkoutToken"), false);
});
