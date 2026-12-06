import assert from "node:assert/strict";
import test from "node:test";
import { isRecoveryDeliveryProjection, projectRecoveryDelivery, type DeliveryAttempt, type DeliveryInput } from "../../../../../src/merchant/recoveries/detail/delivery-projection.js";
import { projectDeliveryCredit, type CreditReservation } from "../../../../../src/merchant/recoveries/detail/delivery-credit.js";

const at = new Date("2026-11-28T11:22:39.000Z");
const due = new Date("2026-11-29T11:22:39.000Z");
const config = { recoveryDeliveryMaxRetries: 3, recoveryDeliveryTemporaryRetryDelayMinutes: 5,
  recoveryDeliveryRateLimitRetryDelayMinutes: 15, recoveryDeliveryMarketingRetryDelayMinutes: 1440, checkoutRecoveryLifetimeDays: 21 };
const logicalKey = "recovery:shop:recovery-outreach:original";
const debitKey = (source: string) => `debit:${source}`;
const scope = { shopId: "shop", platform: "WOOCOMMERCE" as const, logicalKey, expectedReservationId: "reservation" };
const original: DeliveryAttempt = {
  id: "original", checkoutRecoveryId: "recovery", sequence: 1, trigger: "INITIAL", recipient: "447700900001",
  initiatedBy: null, status: "FAILED", sentAt: at, customerRespondedAt: null, outboundMessageId: "message",
  failureCode: "WHATSAPP_DELIVERY_FAILED:131049",
  outboundMessage: { id: "message", conversationId: "conversation", direction: "OUTBOUND", senderType: "AUTOMATION",
    status: "FAILED", providerMessageId: "wamid.secret", providerDispatchKey: "private-permit", providerDispatchAdmittedAt: at,
    providerFailureCode: "131049", sentAt: at, failedAt: at, deliveredAt: null, readAt: null },
  deliveryRetryIntent: { id: "intent", failedAttemptId: "original", failedMessageId: "message", fundingReservationId: "reservation",
    providerFailureCode: "131049", cancelledAt: null, policy: "PROVIDER_POLICY_HOLD", notBeforeAt: due,
    expectedGeneration: 1, expectedLastExternalActivityAt: at, repairResolution: null, automaticRepairEvidence: [] },
};
const input = (changes: Partial<DeliveryInput> = {}): DeliveryInput => ({ recoveryId: "recovery", conversationId: "conversation",
  generation: 1, lastExternalActivityAt: at, recoveryStatus: "MESSAGE_SENT", completedAt: null, expiredAt: null,
  superseded: false, customerResponded: false, contactRestricted: false, humanControlled: false, now: at, config,
  attempts: [original], credits: new Map(), ...changes });
const projection = (changes: Partial<DeliveryInput> = {}) => {
  const value = projectRecoveryDelivery(input(changes));
  assert.ok(value && isRecoveryDeliveryProjection(value));
  return value;
};
function withPolicy(code: string, policy: string, notBeforeAt: Date | null, repairResolution: NonNullable<DeliveryAttempt["deliveryRetryIntent"]>["repairResolution"] = null): DeliveryAttempt {
  return { ...original, outboundMessage: { ...original.outboundMessage!, providerFailureCode: code },
    deliveryRetryIntent: { ...original.deliveryRetryIntent!, providerFailureCode: code, policy, notBeforeAt, repairResolution } };
}
function reservation(changes: Partial<CreditReservation> = {}): CreditReservation {
  return { id: "reservation", shopId: "shop", sourceKey: logicalKey, quantity: 1, status: "COMMITTED",
    billingPeriodEntitlementCounterId: null, billingPeriodEntitlementCounter: null,
    counter: { shopId: "shop", counter: "LIFETIME_FREE_RECOVERY_CREDITS" }, purchasedCreditPurchaseId: null, purchasedCreditPurchase: null,
    promotionalCreditGrantId: null, promotionalCreditGrant: null, committedUsageEventId: "debit", compensationUsageEventId: "correction",
    compensationReason: "WHATSAPP_DELIVERY_FAILED", compensationDisposition: "RESTORED_SPENDABLE", compensatedAt: at,
    committedUsageEvent: { id: "debit", shopId: "shop", provider: "WOOCOMMERCE", metric: "RECOVERY_CONVERSATION", quantity: 1,
      idempotencyKey: debitKey(logicalKey), sourceType: "FREE_RECOVERY_RESERVATION", sourceId: "reservation", correctionOfUsageEventId: null, billingPeriodId: null },
    compensationUsageEvent: { id: "correction", shopId: "shop", provider: "WOOCOMMERCE", metric: "RECOVERY_CONVERSATION", quantity: -1,
      idempotencyKey: "arch028-undelivered:reservation", sourceType: "RECOVERY_UNDELIVERABLE_COMPENSATION", sourceId: "reservation", correctionOfUsageEventId: "debit", billingPeriodId: null }, ...changes };
}

test("131049 exposes a recorded lower bound and no guarantee after cooldown", () => {
  const result = projection({ credits: new Map([[1, projectDeliveryCredit([reservation()], scope, debitKey)]]) });
  assert.equal(result.initial.retryStatus, "COOLDOWN");
  assert.equal(result.initial.recordedNotBeforeAt, due.toISOString());
  assert.equal(result.initial.additionalAttemptsRecorded, 0);
  assert.equal(result.initial.additionalAttemptsRemaining, 3);
  assert.equal(result.initial.history[0]?.failureReason, "MARKETING_RESTRICTED");
  assert.equal(result.initial.history[0]?.credit.state, "RESTORED_SPENDABLE");
  assert.equal(projection({ now: due }).initial.retryStatus, "AWAITING_REVALIDATION");
  assert.doesNotMatch(JSON.stringify(result), /131049|447700900001|wamid|private-permit|reservation|intent|conversation/);
});
test("supersession, closed checkout, withdrawal of contact, human control and reply hide retry date", () => {
  for (const [changes, expected] of [
    [{ superseded: true }, "SUPERSEDED"], [{ generation: 2 }, "SUPERSEDED"],
    [{ recoveryStatus: "COMPLETED" }, "RECOVERY_CLOSED"], [{ customerResponded: true }, "CUSTOMER_RESPONDED"],
    [{ contactRestricted: true }, "CONTACT_RESTRICTED"], [{ humanControlled: true }, "HUMAN_CONTROL"],
    [{ config: { ...config, checkoutRecoveryLifetimeDays: 1 }, now: due }, "RECOVERY_CLOSED"],
    [{ config: { ...config, recoveryDeliveryMaxRetries: 0 } }, "DISABLED_BY_CONFIG"],
    [{ config: null }, "CONFIGURATION_UNAVAILABLE"],
  ] as const) {
    const slot = projection(changes).initial;
    assert.equal(slot.retryStatus, expected);
    assert.equal(slot.recordedNotBeforeAt, null);
  }
  assert.equal(projection({ attempts: [{ ...original, deliveryRetryIntent: { ...original.deliveryRetryIntent!, cancelledAt: at } }] }).initial.retryStatus, "CANCELLED");
});
test("repair, review and permanent failures remain distinct; recorded repair is not a verified provider permit", () => {
  const repair = withPolicy("190", "REPAIR_REQUIRED", null);
  assert.equal(projection({ attempts: [repair] }).initial.retryStatus, "REPAIR_REQUIRED");
  const released = withPolicy("190", "REPAIR_REQUIRED", due, { providerFailureCode: "190", disposition: "REPAIR_VERIFIED", resolvedAt: at });
  assert.equal(projection({ attempts: [released], now: due }).initial.retryStatus, "AWAITING_REVALIDATION");
  const automatic = { ...repair, deliveryRetryIntent: { ...repair.deliveryRetryIntent!, notBeforeAt: due,
    automaticRepairEvidence: [{ providerFailureCode: "190", resolvedAt: at }] } };
  assert.equal(projection({ attempts: [automatic], now: due }).initial.retryStatus, "AWAITING_REVALIDATION");
  assert.equal(projection({ attempts: [withPolicy("999999", "REVIEW_REQUIRED", null)] }).initial.retryStatus, "REVIEW_REQUIRED");
  assert.equal(projection({ attempts: [withPolicy("999999", "REVIEW_REQUIRED", due, { providerFailureCode: "999999", disposition: "REVIEW_TEMPORARY", resolvedAt: at })] }).initial.retryStatus, "COOLDOWN");
  const optedOut = projection({ attempts: [withPolicy("131050", "DO_NOT_RETRY", null)] }).initial;
  assert.equal(optedOut.retryStatus, "DO_NOT_RETRY");
  assert.equal(optedOut.history[0]?.failureReason, "MARKETING_OPT_OUT");
  assert.equal(projection({ attempts: [withPolicy("131050", "REVIEW_REQUIRED", due, { providerFailureCode: "131050", disposition: "REVIEW_TEMPORARY", resolvedAt: at })] }).initial.retryStatus, "DO_NOT_RETRY");
});
test("historic failure without intent and uncertain provider outcome cannot imply a retry", () => {
  assert.equal(projection({ attempts: [{ ...original, deliveryRetryIntent: null }] }).initial.retryStatus, "NOT_RECORDED");
  const unknown = { ...original, deliveryRetryIntent: null, outboundMessage: { ...original.outboundMessage!, providerMessageId: null, sentAt: null } };
  assert.equal(projection({ attempts: [unknown] }).initial.retryStatus, "OUTCOME_UNKNOWN");
  const accepted = { ...original, status: "WAITING_FOR_RESPONSE", deliveryRetryIntent: null,
    outboundMessage: { ...original.outboundMessage!, status: "SENT", failedAt: null, providerFailureCode: null } };
  assert.equal(projection({ attempts: [accepted] }).initial.history[0]?.deliveryState, "PROVIDER_ACCEPTED");
  assert.equal(projection({ attempts: [accepted] }).initial.retryStatus, "NONE");
});
test("budget uses the validated physical retry lineage, independently per slot", () => {
  const next = { ...original, id: "retry_intent", sequence: 4, outboundMessageId: "retry-message",
    outboundMessage: { ...original.outboundMessage!, id: "retry-message" },
    deliveryRetryIntent: { ...original.deliveryRetryIntent!, id: "next-intent", failedAttemptId: "retry_intent", failedMessageId: "retry-message" } };
  const follow = { ...original, id: "follow", sequence: 2, trigger: "NO_RESPONSE_FOLLOW_UP", initiatedBy: "AUTOMATION", outboundMessageId: "follow-message",
    outboundMessage: { ...original.outboundMessage!, id: "follow-message" }, deliveryRetryIntent: { ...original.deliveryRetryIntent!, id: "follow-intent", failedAttemptId: "follow", failedMessageId: "follow-message" } };
  const value = projection({ attempts: [next, follow, original], config: { ...config, recoveryDeliveryMaxRetries: 1 } });
  assert.equal(value.initial.additionalAttemptsRecorded, 1);
  assert.equal(value.initial.additionalAttemptsRemaining, 0);
  assert.equal(value.initial.retryStatus, "EXHAUSTED");
  assert.equal(value.followUp.additionalAttemptsRecorded, 0);
  assert.equal(value.followUp.additionalAttemptsRemaining, 1);
  const orphan = projection({ attempts: [next] }).initial;
  assert.equal(orphan.retryStatus, "OUTCOME_UNKNOWN");
  assert.equal(orphan.additionalAttemptsRemaining, null);
});
test("credit disposition is exact and historical; conflicting or missing source is not restoration", () => {
  for (const state of ["RESTORED_SPENDABLE", "HELD_FOR_REFUND", "HISTORICAL_ONLY"] as const) {
    assert.deepEqual(projectDeliveryCredit([reservation({ compensationDisposition: state })], scope, debitKey), { state, compensatedAt: at.toISOString() });
  }
  for (const rows of [[], [reservation({ shopId: "foreign" })], [reservation({ id: "other" })],
    [reservation({ compensationUsageEvent: null })], [reservation({ compensationUsageEvent: { ...reservation().compensationUsageEvent!, quantity: 1 } })],
    [reservation(), reservation({ id: "second" })]]) {
    assert.equal(projectDeliveryCredit(rows, scope, debitKey).state, "UNKNOWN");
  }
  assert.equal(projectDeliveryCredit([], { ...scope, expectedReservationId: null }, debitKey).state, "NOT_RECORDED");
  const row = reservation({ status: "RELEASED", committedUsageEventId: null, committedUsageEvent: null,
    compensationUsageEventId: null, compensationUsageEvent: null, compensationReason: null, compensationDisposition: null, compensatedAt: null });
  assert.equal(projectDeliveryCredit([row], scope, debitKey).state, "RELEASED");
});
test("period-owned credit, provider and debit identity are verified on both platforms", () => {
  const paidKey = `paid-included:period:${logicalKey}`;
  const paid = reservation({ sourceKey: paidKey, counter: null, billingPeriodEntitlementCounterId: "counter",
    billingPeriodEntitlementCounter: { shopId: "shop", billingPeriodId: "period", counter: "INCLUDED_RECOVERY_CREDITS" },
    committedUsageEvent: { ...reservation().committedUsageEvent!, provider: "SHOPIFY", billingPeriodId: "period", sourceType: "PAID_RECOVERY_CONVERSATION", sourceId: paidKey, idempotencyKey: debitKey(paidKey) },
    compensationUsageEvent: { ...reservation().compensationUsageEvent!, provider: "SHOPIFY", billingPeriodId: "period" } });
  const shopify = { ...scope, platform: "SHOPIFY" as const };
  assert.equal(projectDeliveryCredit([paid], shopify, debitKey).state, "RESTORED_SPENDABLE");
  assert.equal(projectDeliveryCredit([paid], scope, debitKey).state, "UNKNOWN");
  assert.equal(projectDeliveryCredit([paid, reservation()], shopify, debitKey).state, "UNKNOWN");
  assert.equal(projectDeliveryCredit([{ ...paid, billingPeriodEntitlementCounter: { ...paid.billingPeriodEntitlementCounter!, shopId: "other" } }], shopify, debitKey).state, "UNKNOWN");
});
test("strict response contract rejects arbitrary fields, raw failure codes and invalid identity", () => {
  const value = projection();
  assert.equal(isRecoveryDeliveryProjection({ ...value, secret: "leak" }), false);
  assert.equal(isRecoveryDeliveryProjection({ ...value, initial: { ...value.initial, history: [{ ...value.initial.history[0], failureReason: "131049" }] } }), false);
  assert.equal(isRecoveryDeliveryProjection({ ...value, initial: { ...value.initial, history: [{ ...value.initial.history[0], credit: { state: "RESTORED_SPENDABLE", compensatedAt: null } }] } }), false);
  assert.equal(projectRecoveryDelivery(input({ attempts: [{ ...original, checkoutRecoveryId: "foreign" }] })), null);
});

test("a recorded preparation denial has a merchant-safe reason and no pending retry", () => {
  const attempt = {
    ...original,
    status: "PENDING",
    sentAt: null,
    outboundMessageId: null,
    outboundMessage: null,
    deliveryRetryIntent: null,
    failureCode: "OUTREACH_EVALUATION_DENIED",
  };
  const result = projection({ recoveryStatus: "DETECTED", attempts: [attempt] });
  assert.equal(result.initial.history[0]?.deliveryState, "NO_RECORDED_SUBMISSION");
  assert.equal(result.initial.history[0]?.failureReason, "RECOVERY_ACCESS_UNAVAILABLE");
  assert.equal(result.initial.retryStatus, "NONE");
  assert.equal(projection({ attempts: [{ ...attempt, failureCode: "INTERNAL" }] }).initial.history[0]?.failureReason, null);
});

test("setting rechecks and cancellation retain the reason without a WhatsApp submission", () => {
  const attempt = {
    ...original,
    status: "PENDING",
    sentAt: null,
    outboundMessageId: null,
    outboundMessage: null,
    deliveryRetryIntent: null,
    failureCode: "CHECKOUT_RECOVERY_DISABLED",
  };
  const waiting = projection({ recoveryStatus: "DETECTED", attempts: [attempt] }).initial;
  assert.equal(waiting.retryStatus, "RETRY_PREPARED");
  assert.equal(waiting.history[0]?.failureReason, "RECOVERY_SETTING_DISABLED");
  const cancelled = projection({ recoveryStatus: "CANCELLED", attempts: [{
    ...attempt, status: "CANCELLED", failureCode: "CHECKOUT_RECOVERY_RECHECK_EXHAUSTED",
  }] }).initial;
  assert.equal(cancelled.retryStatus, "EXHAUSTED");
  assert.equal(cancelled.history[0]?.deliveryState, "NO_RECORDED_SUBMISSION");
  assert.equal(cancelled.history[0]?.failureReason, "RECOVERY_SETTING_DISABLED");
});
