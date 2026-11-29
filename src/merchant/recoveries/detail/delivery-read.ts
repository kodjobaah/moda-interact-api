import type { Prisma } from "@prisma/client";
import { createRecoveryIdempotencyKey } from "@modainteract/moda-interact-shared/billing";
import { MAX_OUTREACH_HISTORY } from "./outreach-projection.js";
import { projectDeliveryCredit } from "./delivery-credit.js";
import { projectRecoveryDelivery, isRecoveryDeliveryProjection, type RecoveryDeliveryProjection } from "./delivery-projection.js";

// Keep this read separate from the existing command-admission selections.
// Provider codes/ids are classification evidence only and never returned.
const attemptSelect = {
  id: true, checkoutRecoveryId: true, sequence: true, trigger: true, recipient: true,
  initiatedBy: true, status: true, sentAt: true, customerRespondedAt: true, outboundMessageId: true, failureCode: true,
  outboundMessage: { select: {
    id: true, conversationId: true, direction: true, senderType: true, status: true,
    providerMessageId: true, providerDispatchKey: true, providerDispatchAdmittedAt: true,
    providerFailureCode: true, sentAt: true, deliveredAt: true, readAt: true, failedAt: true,
  } },
  deliveryRetryIntent: { select: {
    id: true, failedAttemptId: true, failedMessageId: true, fundingReservationId: true, providerFailureCode: true,
    cancelledAt: true, policy: true, notBeforeAt: true, expectedGeneration: true, expectedLastExternalActivityAt: true,
    repairResolution: { select: { providerFailureCode: true, disposition: true, resolvedAt: true } },
    automaticRepairEvidence: { orderBy: [{ resolvedAt: "desc" }, { id: "desc" }], take: 1,
      select: { providerFailureCode: true, resolvedAt: true } },
  } },
} as const satisfies Prisma.RecoveryOutreachAttemptSelect;

const eventSelect = {
  id: true, shopId: true, provider: true, metric: true, quantity: true, idempotencyKey: true,
  sourceType: true, sourceId: true, correctionOfUsageEventId: true, billingPeriodId: true,
} as const satisfies Prisma.UsageEventSelect;
const reservationSelect = {
  id: true, shopId: true, sourceKey: true, quantity: true, status: true,
  billingPeriodEntitlementCounterId: true,
  billingPeriodEntitlementCounter: { select: { shopId: true, billingPeriodId: true, counter: true } },
  counter: { select: { shopId: true, counter: true } },
  purchasedCreditPurchaseId: true, purchasedCreditPurchase: { select: { shopId: true } },
  promotionalCreditGrantId: true, promotionalCreditGrant: { select: { shopId: true } },
  committedUsageEventId: true, committedUsageEvent: { select: eventSelect },
  compensationUsageEventId: true, compensationUsageEvent: { select: eventSelect },
  compensationReason: true, compensationDisposition: true, compensatedAt: true,
} as const satisfies Prisma.UsageReservationSelect;

export const deliveryOwnerSelect = {
  id: true, shopId: true, customerId: true, checkoutToken: true, generation: true, lastExternalActivityAt: true,
  status: true, completedAt: true, expiredAt: true, admissionBlockReason: true,
  customer: { select: { shopId: true } },
  conversation: { select: { id: true, shopId: true, customerId: true, checkoutRecoveryId: true,
    type: true, controlMode: true, inboundVersion: true, lastInboundAt: true } },
} as const satisfies Prisma.CheckoutRecoverySelect;
export type DeliveryOwner = Prisma.CheckoutRecoveryGetPayload<{ select: typeof deliveryOwnerSelect }>;

export class RecoveryDeliveryIntegrityError extends Error {
  constructor() { super("recovery_delivery_integrity_invalid"); this.name = "RecoveryDeliveryIntegrityError"; }
}

/** Caller must authenticate the merchant and check feature access where
 * required. Read all evidence within the same repeatable-read transaction.
 * No writes, Redis, cross-merchant recipient lookup or provider calls. */
export async function readOwnedRecoveryDelivery(tx: Prisma.TransactionClient, input: {
  shopId: string; platform: "SHOPIFY" | "WOOCOMMERCE"; owner: DeliveryOwner; now: Date;
}): Promise<RecoveryDeliveryProjection> {
  const { owner, shopId, platform, now } = input;
  const conversation = owner.conversation;
  if (owner.shopId !== shopId || (owner.customerId !== null && owner.customer?.shopId !== shopId) ||
      (conversation && (conversation.type !== "RECOVERY" || conversation.checkoutRecoveryId !== owner.id ||
        (conversation.shopId !== null && conversation.shopId !== shopId) ||
        (conversation.customerId !== null && conversation.customerId !== owner.customerId)))) throw new RecoveryDeliveryIntegrityError();
  const attempts = await tx.recoveryOutreachAttempt.findMany({
    where: { checkoutRecoveryId: owner.id, checkoutRecovery: { shopId } },
    orderBy: { sequence: "asc" }, take: MAX_OUTREACH_HISTORY + 1, select: attemptSelect,
  });
  if (attempts.length > MAX_OUTREACH_HISTORY || attempts.some(attempt => attempt.checkoutRecoveryId !== owner.id ||
      (attempt.outboundMessage && (attempt.outboundMessage.conversationId !== conversation?.id || attempt.outboundMessage.id !== attempt.outboundMessageId)))) {
    throw new RecoveryDeliveryIntegrityError();
  }
  const keys = attempts.map(attempt => createRecoveryIdempotencyKey(shopId, `recovery-outreach:${attempt.id}`));
  if (new Set(keys).size !== keys.length) throw new RecoveryDeliveryIntegrityError();
  const [config, newer, reservations, inbound] = await Promise.all([
    tx.backgroundRuntimeConfig.findUnique({ where: { id: "default" }, select: {
      checkoutRecoveryLifetimeDays: true, recoveryDeliveryMaxRetries: true, recoveryDeliveryTemporaryRetryDelayMinutes: true,
      recoveryDeliveryRateLimitRetryDelayMinutes: true, recoveryDeliveryMarketingRetryDelayMinutes: true,
    } }),
    tx.checkoutRecovery.findFirst({ where: { shopId, checkoutToken: owner.checkoutToken, generation: { gt: owner.generation } }, select: { id: true } }),
    keys.length ? tx.usageReservation.findMany({ where: { shopId, OR: [
      { sourceKey: { in: keys } },
      { AND: [{ sourceKey: { startsWith: "paid-included:" } }, { OR: keys.map(key => ({ sourceKey: { endsWith: `:${key}` } })) }] },
    ] }, orderBy: { id: "asc" }, take: MAX_OUTREACH_HISTORY * 2 + 1, select: reservationSelect }) : Promise.resolve([]),
    conversation ? tx.conversationMessage.findFirst({ where: { conversationId: conversation.id, direction: "INBOUND", senderType: "CUSTOMER" }, select: { id: true } }) : Promise.resolve(null),
  ]);
  if (reservations.length > MAX_OUTREACH_HISTORY * 2) throw new RecoveryDeliveryIntegrityError();
  const credits = new Map(attempts.map((attempt, index) => [attempt.sequence, projectDeliveryCredit(reservations, {
    shopId, platform, logicalKey: keys[index]!, expectedReservationId: attempt.deliveryRetryIntent?.fundingReservationId ?? null,
  }, sourceKey => createRecoveryIdempotencyKey(shopId, sourceKey))] as const));
  const projection = projectRecoveryDelivery({ recoveryId: owner.id, conversationId: conversation?.id ?? null,
    generation: owner.generation, lastExternalActivityAt: owner.lastExternalActivityAt, recoveryStatus: owner.status,
    completedAt: owner.completedAt, expiredAt: owner.expiredAt, superseded: newer !== null,
    customerResponded: !!inbound || !!conversation?.lastInboundAt || (conversation?.inboundVersion ?? 0) > 0,
    contactRestricted: owner.admissionBlockReason === "WHATSAPP_RECIPIENT_SUPPRESSED", humanControlled: conversation?.controlMode === "HUMAN",
    config, now, attempts, credits });
  if (!projection || !isRecoveryDeliveryProjection(projection)) throw new RecoveryDeliveryIntegrityError();
  return projection;
}
