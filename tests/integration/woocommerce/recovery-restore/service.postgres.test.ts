import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createHash } from "node:crypto";
import { createRecoveryIdempotencyKey } from "@modainteract/moda-interact-shared/billing";
import { PrismaClient } from "@prisma/client";
import { WooConfirmedSentOfferResolver } from "../../../../src/woocommerce/recovery-restore/offer-resolver.js";
import { WooRecoveryRestoreService } from "../../../../src/woocommerce/recovery-restore/service.js";

const databaseUrl = process.env.ARCH053_WOO_RESTORE_TEST_DATABASE_URL;
if (!databaseUrl)
  throw new Error("ARCH053_WOO_RESTORE_TEST_DATABASE_URL is required");

const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
const now = new Date();
const shopId = "restore_shop";
const installationId = "restore_installation";
const canonicalSiteUrl = "https://merchant.example/store";
const checkoutToken = "same_checkout_token";
const principal = {
  shopId,
  installationId,
  canonicalSiteUrl,
  credentialVersion: 3,
};

function token(byte: number): string {
  return Buffer.alloc(32, byte).toString("base64url");
}

function storedUrl(recoveryId: string, value: string): string {
  return `${canonicalSiteUrl}/?moda_interact_resume=1&r=${recoveryId}&t=${value}`;
}

async function insertRecovery(input: {
  id: string;
  token: string;
  checkoutToken: string;
  generation: number;
  status: string;
  lastActivityAt: Date;
  snapshot: unknown;
  completedAt?: Date | null;
  expiredAt?: Date | null;
  messageSentAt?: Date;
}) {
  await prisma.$executeRaw`
    INSERT INTO "commerce"."CheckoutRecovery"
      ("id", "shopId", "checkoutToken", "generation", "status", "completedAt", "expiredAt",
       "lastExternalActivityAt", "checkoutUrl", "wooRestoreSnapshot", "messageSentAt", "updatedAt")
    VALUES (${input.id}, ${shopId}, ${input.checkoutToken}, ${input.generation}, CAST(${input.status} AS "commerce"."CheckoutRecoveryStatus"),
      ${input.completedAt ?? null}, ${input.expiredAt ?? null}, ${input.lastActivityAt},
      ${storedUrl(input.id, input.token)}, CAST(${JSON.stringify(input.snapshot)} AS jsonb),
      ${input.messageSentAt ?? null}, CURRENT_TIMESTAMP)
  `;
}

async function insertConversation(
  recoveryId: string,
  conversationId: string,
): Promise<void> {
  await prisma.$executeRaw`
    INSERT INTO "whatsapp"."Conversation" ("id", "checkoutRecoveryId", "type", "updatedAt")
    VALUES (${conversationId}, ${recoveryId}, 'RECOVERY', CURRENT_TIMESTAMP)
  `;
}

async function insertAttempt(input: {
  recoveryId: string;
  conversationId: string;
  attemptId: string;
  sequence?: number;
  status: string;
  sentAt: Date | null;
  outboundMessageId: string | null;
  message?: {
    id: string;
    status: string;
    providerMessageId: string | null;
    content: string;
  };
}): Promise<void> {
  if (input.message) {
    await prisma.$executeRaw`
      INSERT INTO "whatsapp"."ConversationMessage"
        ("id", "conversationId", "direction", "senderType", "status", "providerMessageId", "content")
      VALUES (${input.message.id}, ${input.conversationId}, 'OUTBOUND', 'AUTOMATION',
        CAST(${input.message.status} AS "whatsapp"."MessageStatus"), ${input.message.providerMessageId}, ${input.message.content})
    `;
  }
  await prisma.$executeRaw`
    INSERT INTO "commerce"."RecoveryOutreachAttempt"
      ("id", "checkoutRecoveryId", "recipient", "sequence", "trigger", "status",
       "configuredOfferMode", "sentAt", "outboundMessageId", "updatedAt")
    VALUES (${input.attemptId}, ${input.recoveryId}, '447400000000', ${input.sequence ?? 1},
      'INITIAL', CAST(${input.status} AS "commerce"."RecoveryOutreachStatus"), 'NONE', ${input.sentAt}, ${input.outboundMessageId}, CURRENT_TIMESTAMP)
  `;
}

after(async () => prisma.$disconnect());

test("PostgreSQL resolver query enforces latest generation and returns coupon codes only as snapshot data", async () => {
  await prisma.$executeRaw`
    INSERT INTO "public"."BackgroundRuntimeConfig" ("id", "checkoutRecoveryLifetimeDays", "updatedAt")
    VALUES ('default', 21, CURRENT_TIMESTAMP)
    ON CONFLICT ("id") DO UPDATE SET "checkoutRecoveryLifetimeDays" = 21, "updatedAt" = CURRENT_TIMESTAMP
  `;
  const lifetimeConstraint = await prisma.$queryRaw<Array<{ exists: boolean }>>`
    SELECT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'ck_arch016_checkout_recovery_lifetime'
        AND conrelid = '"public"."BackgroundRuntimeConfig"'::regclass
    ) AS "exists"
  `;
  assert.equal(
    lifetimeConstraint[0]?.exists,
    false,
    "canonical migrations remove the legacy lifetime check",
  );
  await prisma.$executeRaw`
    INSERT INTO "commerce"."Shop" ("id", "domain", "status", "platform", "shopifyShopId", "updatedAt")
    VALUES (${shopId}, ${canonicalSiteUrl}, 'ACTIVE', 'WOOCOMMERCE', NULL, CURRENT_TIMESTAMP)
  `;
  await prisma.$executeRaw`
    INSERT INTO "woocommerce"."WooCommerceInstallation"
      ("id", "shopId", "canonicalSiteUrl", "status", "credentialDigest", "credentialVersion", "revokedAt")
    VALUES (${installationId}, ${shopId}, ${canonicalSiteUrl}, 'ACTIVE', ${Buffer.alloc(32)}, 3, NULL)
  `;
  await prisma.$executeRaw`
    INSERT INTO "commerce"."Shop" ("id", "domain", "status", "platform", "shopifyShopId", "updatedAt")
    VALUES ('other_shop', 'https://other.example', 'ACTIVE', 'WOOCOMMERCE', NULL, CURRENT_TIMESTAMP)
  `;
  await prisma.$executeRaw`
    INSERT INTO "woocommerce"."WooCommerceInstallation"
      ("id", "shopId", "canonicalSiteUrl", "status", "credentialDigest", "credentialVersion", "revokedAt")
    VALUES ('other_installation', 'other_shop', 'https://other.example', 'ACTIVE', ${Buffer.alloc(32)}, 1, NULL)
  `;

  const originalSnapshot = {
    schemaVersion: "woo.cart-restore.v1",
    kind: "supported",
    appliedCouponCodes: ["EXPIRED10"],
    lines: [{ productId: "101", quantity: 2 }],
  };
  const priorToken = token(1);
  const currentToken = token(2);
  const unsupportedToken = token(3);
  const staleToken = token(4);
  const eightDaysToken = token(6);
  const futureActivityToken = token(9);
  await insertRecovery({
    id: "restore_old_generation",
    token: priorToken,
    checkoutToken,
    generation: 1,
    status: "COMPLETED",
    completedAt: now,
    lastActivityAt: now,
    snapshot: originalSnapshot,
  });
  await insertRecovery({
    id: "restore_current_generation",
    token: currentToken,
    checkoutToken,
    generation: 2,
    status: "MESSAGE_SENT",
    lastActivityAt: new Date(now.getTime() - 60_000),
    snapshot: originalSnapshot,
  });
  await insertRecovery({
    id: "restore_unsupported",
    token: unsupportedToken,
    checkoutToken: "unsupported_checkout",
    generation: 1,
    status: "DETECTED",
    lastActivityAt: now,
    snapshot: {
      schemaVersion: "woo.cart-restore.v1",
      kind: "unsupported",
      reason: "ITEMS_UNAVAILABLE",
      appliedCouponCodes: ["EXPIRED10"],
    },
  });
  await insertRecovery({
    id: "restore_stale",
    token: staleToken,
    checkoutToken: "stale_checkout",
    generation: 1,
    status: "DETECTED",
    lastActivityAt: new Date(now.getTime() - 22 * 24 * 60 * 60 * 1000),
    snapshot: originalSnapshot,
  });
  await insertRecovery({
    id: "restore_eight_days",
    token: eightDaysToken,
    checkoutToken: "eight_days_checkout",
    generation: 1,
    status: "DETECTED",
    lastActivityAt: new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000),
    snapshot: originalSnapshot,
  });
  await insertRecovery({
    id: "restore_future_activity",
    token: futureActivityToken,
    checkoutToken: "future_activity_checkout",
    generation: 1,
    status: "DETECTED",
    lastActivityAt: new Date(now.getTime() + 1),
    snapshot: originalSnapshot,
  });
  const confirmedOfferSet = {
    schemaVersion: "moda.outreach.checkout-offers.v1",
    offers: [
      {
        offerId: "offer-one",
        providerDiscountId: "discount-one",
        method: "CODE",
        code: "SAVE15",
      },
      {
        offerId: "offer-two",
        providerDiscountId: "discount-two",
        method: "AUTOMATIC",
        code: null,
      },
    ],
  };
  const confirmedReceipt = JSON.stringify({
    contract: "moda.whatsapp.automated-template-parameters.v1",
    recoveryPromise: {
      kind: "CHECKOUT_DISCOUNT",
      promotionTarget: "CHECKOUT",
      offerSet: confirmedOfferSet,
    },
  });
  await insertConversation(
    "restore_old_generation",
    "conversation_old_generation",
  );
  await insertAttempt({
    recoveryId: "restore_old_generation",
    conversationId: "conversation_old_generation",
    attemptId: "attempt_old_generation",
    status: "WAITING_FOR_RESPONSE",
    sentAt: now,
    outboundMessageId: "message_old_generation",
    message: {
      id: "message_old_generation",
      status: "SENT",
      providerMessageId: "provider_old",
      content: confirmedReceipt,
    },
  });
  await insertConversation(
    "restore_current_generation",
    "conversation_current_generation",
  );
  await insertAttempt({
    recoveryId: "restore_current_generation",
    conversationId: "conversation_current_generation",
    attemptId: "attempt_current_generation",
    status: "WAITING_FOR_RESPONSE",
    sentAt: now,
    outboundMessageId: "message_current_generation",
    message: {
      id: "message_current_generation",
      status: "DELIVERED",
      providerMessageId: "provider_current",
      content: confirmedReceipt,
    },
  });
  const failedToken = token(10);
  await insertRecovery({
    id: "restore_failed_attempt",
    token: failedToken,
    checkoutToken: "failed_checkout",
    generation: 1,
    status: "DETECTED",
    lastActivityAt: now,
    snapshot: originalSnapshot,
  });
  await insertConversation(
    "restore_failed_attempt",
    "conversation_failed_attempt",
  );
  await insertAttempt({
    recoveryId: "restore_failed_attempt",
    conversationId: "conversation_failed_attempt",
    attemptId: "attempt_failed",
    status: "FAILED",
    sentAt: null,
    outboundMessageId: null,
  });
  const unconfirmedToken = token(11);
  await insertRecovery({
    id: "restore_unconfirmed_attempt",
    token: unconfirmedToken,
    checkoutToken: "unconfirmed_checkout",
    generation: 1,
    status: "DETECTED",
    lastActivityAt: now,
    snapshot: originalSnapshot,
  });
  await insertConversation(
    "restore_unconfirmed_attempt",
    "conversation_unconfirmed_attempt",
  );
  await insertAttempt({
    recoveryId: "restore_unconfirmed_attempt",
    conversationId: "conversation_unconfirmed_attempt",
    attemptId: "attempt_unconfirmed",
    status: "PENDING",
    sentAt: null,
    outboundMessageId: "message_unconfirmed",
    message: {
      id: "message_unconfirmed",
      status: "PENDING",
      providerMessageId: null,
      content: confirmedReceipt,
    },
  });
  const duplicateToken = token(12);
  await insertRecovery({
    id: "restore_duplicate_offer",
    token: duplicateToken,
    checkoutToken: "duplicate_offer_checkout",
    generation: 1,
    status: "DETECTED",
    lastActivityAt: now,
    snapshot: originalSnapshot,
  });
  await insertConversation(
    "restore_duplicate_offer",
    "conversation_duplicate_offer",
  );
  const duplicateOfferSet = {
    ...confirmedOfferSet,
    offers: [
      confirmedOfferSet.offers[0],
      { ...confirmedOfferSet.offers[1], providerDiscountId: "discount-one" },
    ],
  };
  await insertAttempt({
    recoveryId: "restore_duplicate_offer",
    conversationId: "conversation_duplicate_offer",
    attemptId: "attempt_duplicate_offer",
    status: "WAITING_FOR_RESPONSE",
    sentAt: now,
    outboundMessageId: "message_duplicate_offer",
    message: {
      id: "message_duplicate_offer",
      status: "READ",
      providerMessageId: "provider_duplicate",
      content: JSON.stringify({
        contract: "moda.whatsapp.automated-template-parameters.v1",
        recoveryPromise: {
          kind: "CHECKOUT_DISCOUNT",
          promotionTarget: "CHECKOUT",
          offerSet: duplicateOfferSet,
        },
      }),
    },
  });
  await prisma.$executeRaw`
    INSERT INTO "commerce"."CheckoutRecovery"
      ("id", "shopId", "checkoutToken", "generation", "status", "lastExternalActivityAt",
       "checkoutUrl", "wooRestoreSnapshot", "updatedAt")
    VALUES ('restore_other_shop', 'other_shop', 'other_checkout', 1, 'DETECTED', ${now},
      ${`https://other.example/?moda_interact_resume=1&r=restore_other_shop&t=${token(5)}`},
      CAST(${JSON.stringify(originalSnapshot)} AS jsonb), CURRENT_TIMESTAMP)
  `;

  const resolver = new WooRecoveryRestoreService(
    prisma,
    new WooConfirmedSentOfferResolver(prisma, {
      warn() {},
    } as never),
    () => now,
  );
  const current = await resolver.resolve(principal, {
    schemaVersion: "woo.restore.resolve.v1",
    recoveryId: "restore_current_generation",
    token: currentToken,
  });
  assert.ok(current);
  assert.deepEqual(current.snapshot, originalSnapshot);
  assert.deepEqual(current.outreachOffer, {
    kind: "CHECKOUT_OFFERS",
    offers: [
      { method: "CODE", providerDiscountId: "discount-one", code: "SAVE15" },
      { method: "AUTOMATIC", providerDiscountId: "discount-two" },
    ],
  });
  assert.equal(
    await resolver.resolveBillingPhone(principal, {
      recoveryId: "restore_current_generation",
      token: currentToken,
      checkoutKey: checkoutToken,
    }),
    "+447400000000",
  );

  const resumedId = "restore_resumed_phone";
  const resumedKey = "resumed_phone_checkout";
  const resumedToken = token(17);
  await insertRecovery({
    id: resumedId,
    token: resumedToken,
    checkoutToken: resumedKey,
    generation: 1,
    status: "CANCELLED",
    lastActivityAt: now,
    snapshot: originalSnapshot,
  });
  await insertAttempt({
    recoveryId: resumedId,
    conversationId: "unused_phone_conversation",
    attemptId: "attempt_resumed_phone",
    status: "PENDING",
    sentAt: null,
    outboundMessageId: null,
  });
  const resumedPhoneRequest = {
    recoveryId: resumedId,
    token: resumedToken,
    checkoutKey: resumedKey,
  };
  assert.equal(
    await resolver.resolveBillingPhone(principal, resumedPhoneRequest),
    null,
  );
  await prisma.checkoutRecoveryStatusHistory.create({
    data: {
      checkoutRecoveryId: resumedId,
      fromStatus: "DETECTED",
      toStatus: "CANCELLED",
      reason: "CHECKOUT_RESUMED",
      source: "woocommerce.checkout",
    },
  });
  const resumedBasketRequest = {
    schemaVersion: "woo.restore.resolve.v1" as const,
    recoveryId: resumedId,
    token: resumedToken,
  };
  assert.equal(await resolver.resolve(principal, resumedBasketRequest), null);
  const replay = await resolver.resolve(principal, resumedBasketRequest, true);
  assert.deepEqual(replay?.snapshot, originalSnapshot);
  assert.equal(replay?.checkoutAlreadyResumed, true);
  assert.equal(
    (await prisma.checkoutRecovery.findUnique({ where: { id: resumedId } }))
      ?.status,
    "CANCELLED",
  );
  await insertRecovery({
    id: "restore_newer_phone_generation",
    token: token(18),
    checkoutToken: resumedKey,
    generation: 2,
    status: "DETECTED",
    lastActivityAt: now,
    snapshot: originalSnapshot,
  });
  assert.equal(
    await resolver.resolve(principal, resumedBasketRequest, true),
    null,
  );
  assert.equal(
    await resolver.resolveBillingPhone(principal, resumedPhoneRequest),
    "+447400000000",
  );
  assert.equal(
    await resolver.resolveBillingPhone(principal, {
      ...resumedPhoneRequest,
      checkoutKey: checkoutToken,
    }),
    null,
  );

  const firstLink = {
    schemaVersion: "woo.restore.resolve.v1" as const,
    recoveryId: "restore_first_sent_link",
    token: token(20),
  };
  const repeatCheckoutKey = "reopen_first_whatsapp_checkout";
  await insertRecovery({
    id: firstLink.recoveryId,
    token: firstLink.token,
    checkoutToken: repeatCheckoutKey,
    generation: 1,
    status: "MESSAGE_SENT",
    messageSentAt: now,
    lastActivityAt: now,
    snapshot: originalSnapshot,
  });
  const firstOpen = await resolver.resolve(principal, firstLink, true);
  assert.deepEqual(firstOpen?.snapshot, originalSnapshot);
  assert.equal(firstOpen?.initialMessageSent, true);
  assert.equal(firstOpen?.checkoutAlreadyResumed, undefined);

  await prisma.checkoutRecovery.update({
    where: { id: firstLink.recoveryId },
    data: { status: "CANCELLED" },
  });
  await prisma.checkoutRecoveryStatusHistory.create({
    data: {
      checkoutRecoveryId: firstLink.recoveryId,
      fromStatus: "MESSAGE_SENT",
      toStatus: "CANCELLED",
      reason: "CHECKOUT_RESUMED",
      source: "woocommerce.checkout",
    },
  });
  const successorId = "restore_unsent_successor";
  await insertRecovery({
    id: successorId,
    token: token(21),
    checkoutToken: repeatCheckoutKey,
    generation: 2,
    status: "DETECTED",
    lastActivityAt: now,
    snapshot: { ...originalSnapshot, lines: [{ productId: "202", quantity: 1 }] },
  });

  assert.equal(await resolver.resolve(principal, firstLink), null);
  const secondOpen = await resolver.resolve(principal, firstLink, true);
  assert.equal(secondOpen?.recoveryId, firstLink.recoveryId);
  assert.equal(secondOpen?.checkoutKey, repeatCheckoutKey);
  assert.deepEqual(secondOpen?.snapshot, originalSnapshot);
  assert.equal(secondOpen?.checkoutAlreadyResumed, true);
  assert.equal(secondOpen?.initialMessageSent, true);
  assert.equal(
    await resolver.resolve(principal, { ...firstLink, token: token(21) }, true),
    null,
  );

  await prisma.checkoutRecovery.update({
    where: { id: successorId },
    data: { status: "CANCELLED" },
  });
  assert.equal(await resolver.resolve(principal, firstLink, true), null);
  await prisma.checkoutRecoveryStatusHistory.create({
    data: {
      checkoutRecoveryId: successorId,
      fromStatus: "DETECTED",
      toStatus: "CANCELLED",
      reason: "CHECKOUT_RESUMED",
      source: "woocommerce.checkout",
    },
  });
  const guestReplay = await resolver.resolve(principal, firstLink, true);
  assert.equal(guestReplay?.recoveryId, firstLink.recoveryId);
  assert.equal(guestReplay?.checkoutKey, repeatCheckoutKey);
  assert.deepEqual(guestReplay?.snapshot, originalSnapshot);
  assert.equal(guestReplay?.checkoutAlreadyResumed, true);

  await prisma.checkoutRecovery.update({
    where: { id: successorId },
    data: { status: "COMPLETED", completedAt: now },
  });
  assert.equal(await resolver.resolve(principal, firstLink, true), null);
  await prisma.checkoutRecovery.update({
    where: { id: successorId },
    data: { status: "CANCELLED", completedAt: null, messageSentAt: now },
  });
  await insertRecovery({
    id: "restore_unsent_third_cycle",
    token: token(22),
    checkoutToken: repeatCheckoutKey,
    generation: 3,
    status: "DETECTED",
    lastActivityAt: now,
    snapshot: originalSnapshot,
  });
  assert.equal(await resolver.resolve(principal, firstLink, true), null);

  // The restored checkout must never inherit the failed attempt's promise.
  // Seed the same exact compensation lineage and historical dispatch evidence
  // that Background persists; no provider or billing writer is mocked here.
  const retryRecoveryId = "restore_retry_offer";
  const retryToken = token(12);
  const retryConversationId = "conversation_retry_offer";
  const earlier = new Date(now.getTime() - 60_000);
  const failedAt = new Date(earlier.getTime() + 1_000);
  const sentAt = new Date(now.getTime() - 1_000);
  const account = "1234567890123",
    phone = "1234567890124";
  await insertRecovery({
    id: retryRecoveryId,
    token: retryToken,
    checkoutToken: "retry_offer_checkout",
    generation: 1,
    status: "MESSAGE_SENT",
    lastActivityAt: earlier,
    snapshot: originalSnapshot,
  });
  await insertConversation(retryRecoveryId, retryConversationId);
  const codeReceipt = (code: string) =>
    JSON.stringify({
      contract: "moda.whatsapp.automated-template-parameters.v1",
      recoveryPromise: {
        kind: "CODE_OFFER",
        promotionTarget: "CHECKOUT",
        providerDiscountId: `discount-${code}`,
        code,
      },
    });
  const originalMessage = await prisma.conversationMessage.create({
    data: {
      conversationId: retryConversationId,
      direction: "OUTBOUND",
      senderType: "AUTOMATION",
      status: "FAILED",
      content: codeReceipt("OLD10"),
      providerMessageId: "wamid.restore-old",
      sentAt: earlier,
      failedAt,
      providerFailureCode: "131016",
      dispatchProviderAccountId: account,
      dispatchProviderPhoneNumberId: phone,
    },
  });
  const originalAttempt = await prisma.recoveryOutreachAttempt.create({
    data: {
      checkoutRecoveryId: retryRecoveryId,
      sequence: 1,
      trigger: "INITIAL",
      status: "FAILED",
      recipient: "447400000000",
      configuredOfferMode: "NONE",
      sentAt: earlier,
      outboundMessageId: originalMessage.id,
    },
  });
  const reservationId = "restore_retry_offer_reservation";
  const reservation = await prisma.$transaction(async (tx) => {
    const counter = await tx.shopEntitlementCounter.create({
      data: {
        shopId,
        counter: "LIFETIME_FREE_RECOVERY_CREDITS",
        grantedQuantity: 2,
      },
    });
    const sourceKey = createRecoveryIdempotencyKey(
      shopId,
      `recovery-outreach:${originalAttempt.id}`,
    );
    const debit = await tx.usageEvent.create({
      data: {
        shopId,
        provider: "WOOCOMMERCE",
        metric: "RECOVERY_CONVERSATION",
        quantity: 1,
        idempotencyKey: createRecoveryIdempotencyKey(shopId, sourceKey),
        sourceType: "FREE_RECOVERY_RESERVATION",
        sourceId: reservationId,
        occurredAt: earlier,
      },
    });
    const correction = await tx.usageEvent.create({
      data: {
        shopId,
        provider: "WOOCOMMERCE",
        metric: "RECOVERY_CONVERSATION",
        quantity: -1,
        idempotencyKey: `arch028-undelivered:${reservationId}`,
        sourceType: "RECOVERY_UNDELIVERABLE_COMPENSATION",
        sourceId: reservationId,
        correctionOfUsageEventId: debit.id,
        occurredAt: failedAt,
      },
    });
    return tx.usageReservation.create({
      data: {
        id: reservationId,
        shopId,
        counterId: counter.id,
        sourceKey,
        status: "COMMITTED",
        quantity: 1,
        committedUsageEventId: debit.id,
        compensationUsageEventId: correction.id,
        compensationReason: "WHATSAPP_DELIVERY_FAILED",
        compensationDisposition: "RESTORED_SPENDABLE",
        compensatedAt: failedAt,
      },
    });
  });
  const intent = await prisma.recoveryOutreachRetryIntent.create({
    data: {
      failedAttemptId: originalAttempt.id,
      failedMessageId: originalMessage.id,
      fundingReservationId: reservation.id,
      providerFailureCode: "131016",
      policy: "AFTER_COOLDOWN",
      notBeforeAt: sentAt,
      expectedGeneration: 1,
      expectedLastExternalActivityAt: earlier,
    },
  });
  const retryId = `retry_${intent.id}`;
  const retry = await prisma.recoveryOutreachAttempt.create({
    data: {
      id: retryId,
      checkoutRecoveryId: retryRecoveryId,
      sequence: 3,
      trigger: "INITIAL",
      status: "PENDING",
      recipient: originalAttempt.recipient,
      configuredOfferMode: "NONE",
    },
  });
  const resolveRetry = () =>
    resolver.resolve(principal, {
      schemaVersion: "woo.restore.resolve.v1",
      recoveryId: retryRecoveryId,
      token: retryToken,
    });
  const noOffer = { kind: "NONE", reason: "NO_CONFIRMED_OFFER" };
  assert.deepEqual((await resolveRetry())?.outreachOffer, noOffer);
  const retryMessage = await prisma.conversationMessage.create({
    data: {
      conversationId: retryConversationId,
      direction: "OUTBOUND",
      senderType: "AUTOMATION",
      status: "SENT",
      content: codeReceipt("RETRY25"),
      providerMessageId: "wamid.restore-retry",
      sentAt,
      providerDispatchKey: `arch046-woo-initial-${createHash("sha256").update(shopId).update("\0").update(retry.id).digest("hex")}`,
      providerDispatchAdmittedAt: sentAt,
      providerDispatchControlRevision: 0,
      dispatchProviderAccountId: account,
      dispatchProviderPhoneNumberId: phone,
    },
  });
  await prisma.recoveryOutreachAttempt.update({
    where: { id: retry.id },
    data: {
      status: "WAITING_FOR_RESPONSE",
      outboundMessageId: retryMessage.id,
      sentAt,
    },
  });
  assert.deepEqual((await resolveRetry())?.outreachOffer, noOffer);
  await prisma.conversationMessage.update({
    where: { id: retryMessage.id },
    data: { status: "DELIVERED", deliveredAt: sentAt },
  });
  const resumed = await resolveRetry();
  assert.deepEqual(resumed?.snapshot, originalSnapshot);
  assert.deepEqual(resumed?.outreachOffer, {
    kind: "CHECKOUT_CODE",
    code: "RETRY25",
    providerDiscountId: "discount-RETRY25",
  });
  await prisma.conversationMessage.update({
    where: { id: originalMessage.id },
    data: { status: "READ", readAt: sentAt },
  });
  assert.deepEqual((await resolveRetry())?.outreachOffer, {
    kind: "NONE",
    reason: "UNVERIFIABLE",
  });

  for (const [id, tokenValue] of [
    ["restore_failed_attempt", failedToken],
    ["restore_unconfirmed_attempt", unconfirmedToken],
  ] as const) {
    const result = await resolver.resolve(principal, {
      schemaVersion: "woo.restore.resolve.v1",
      recoveryId: id,
      token: tokenValue,
    });
    assert.deepEqual(result?.outreachOffer, {
      kind: "NONE",
      reason: "NO_CONFIRMED_OFFER",
    });
  }
  const duplicateOffer = await resolver.resolve(principal, {
    schemaVersion: "woo.restore.resolve.v1",
    recoveryId: "restore_duplicate_offer",
    token: duplicateToken,
  });
  assert.deepEqual(duplicateOffer?.outreachOffer, {
    kind: "NONE",
    reason: "UNVERIFIABLE",
  });
  assert.ok(
    await resolver.resolve(principal, {
      schemaVersion: "woo.restore.resolve.v1",
      recoveryId: "restore_eight_days",
      token: eightDaysToken,
    }),
  );
  assert.equal(
    await resolver.resolve(principal, {
      schemaVersion: "woo.restore.resolve.v1",
      recoveryId: "restore_old_generation",
      token: priorToken,
    }),
    null,
  );
  assert.equal(
    await resolver.resolve(principal, {
      schemaVersion: "woo.restore.resolve.v1",
      recoveryId: "restore_unsupported",
      token: unsupportedToken,
    }),
    null,
  );
  assert.equal(
    await resolver.resolve(principal, {
      schemaVersion: "woo.restore.resolve.v1",
      recoveryId: "restore_stale",
      token: staleToken,
    }),
    null,
  );
  assert.equal(
    await resolver.resolve(principal, {
      schemaVersion: "woo.restore.resolve.v1",
      recoveryId: "restore_future_activity",
      token: futureActivityToken,
    }),
    null,
  );
  assert.equal(
    await resolver.resolve(principal, {
      schemaVersion: "woo.restore.resolve.v1",
      recoveryId: "restore_other_shop",
      token: token(5),
    }),
    null,
  );

  for (const lifetimeDays of [1, 21, 91, 180, 365, 2_147_483_647]) {
    await prisma.$executeRaw`
      UPDATE "public"."BackgroundRuntimeConfig"
      SET "checkoutRecoveryLifetimeDays" = ${lifetimeDays} WHERE "id" = 'default'
    `;
    assert.ok(
      await resolver.resolve(principal, {
        schemaVersion: "woo.restore.resolve.v1",
        recoveryId: "restore_current_generation",
        token: currentToken,
      }),
    );
  }

  const beforeCutoffToken = token(7);
  const atCutoffToken = token(8);
  await insertRecovery({
    id: "restore_before_cutoff",
    token: beforeCutoffToken,
    checkoutToken: "before_cutoff",
    generation: 1,
    status: "DETECTED",
    lastActivityAt: new Date(now.getTime() - 86_400_000 + 1),
    snapshot: originalSnapshot,
  });
  await insertRecovery({
    id: "restore_at_cutoff",
    token: atCutoffToken,
    checkoutToken: "at_cutoff",
    generation: 1,
    status: "DETECTED",
    lastActivityAt: new Date(now.getTime() - 86_400_000),
    snapshot: originalSnapshot,
  });
  await prisma.$executeRaw`
    UPDATE "public"."BackgroundRuntimeConfig"
    SET "checkoutRecoveryLifetimeDays" = 1 WHERE "id" = 'default'
  `;
  assert.ok(
    await resolver.resolve(principal, {
      schemaVersion: "woo.restore.resolve.v1",
      recoveryId: "restore_before_cutoff",
      token: beforeCutoffToken,
    }),
  );
  assert.equal(
    await resolver.resolve(principal, {
      schemaVersion: "woo.restore.resolve.v1",
      recoveryId: "restore_at_cutoff",
      token: atCutoffToken,
    }),
    null,
  );

  await prisma.$executeRaw`
    UPDATE "public"."BackgroundRuntimeConfig"
    SET "checkoutRecoveryLifetimeDays" = 0 WHERE "id" = 'default'
  `;
  assert.equal(
    await resolver.resolve(principal, {
      schemaVersion: "woo.restore.resolve.v1",
      recoveryId: "restore_current_generation",
      token: currentToken,
    }),
    null,
  );
  await prisma.$executeRaw`
    UPDATE "public"."BackgroundRuntimeConfig"
    SET "checkoutRecoveryLifetimeDays" = -1 WHERE "id" = 'default'
  `;
  await assert.rejects(
    resolver.resolve(principal, {
      schemaVersion: "woo.restore.resolve.v1",
      recoveryId: "restore_current_generation",
      token: currentToken,
    }),
    /Invalid checkout recovery lifetime configuration/,
  );
  await prisma.$executeRaw`DELETE FROM "public"."BackgroundRuntimeConfig" WHERE "id" = 'default'`;
  await assert.rejects(
    resolver.resolve(principal, {
      schemaVersion: "woo.restore.resolve.v1",
      recoveryId: "missing_recovery",
      token: currentToken,
    }),
    /Invalid checkout recovery lifetime configuration/,
  );
});
