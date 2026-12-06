import { isOutreachProjection, projectRecoveryOutreach, MAX_OUTREACH_HISTORY,
  type OutreachHistoryItem, type OutreachProjectionAttempt, type OutreachSlotProjection } from "./outreach-projection.js";
import { CREDIT_STATES, type DeliveryCredit } from "./delivery-credit.js";

const PREPARATION_DENIAL = "RECOVERY_ACCESS_UNAVAILABLE";
const SETTING_DISABLED = "RECOVERY_SETTING_DISABLED";
const PREPARATION_REASONS = [PREPARATION_DENIAL, SETTING_DISABLED] as const;
const SETTING_FAILURES = new Set(["CHECKOUT_RECOVERY_DISABLED", "CHECKOUT_RECOVERY_RECHECK_EXHAUSTED"]);
const PROVIDER_FAILURE_REASONS = ["MARKETING_RESTRICTED", "RECIPIENT_UNDELIVERABLE", "MARKETING_OPT_OUT",
  "SERVICE_CONFIGURATION", "TEMPORARY_SERVICE_FAILURE", "RATE_LIMITED", "PERMANENT_FAILURE", "OTHER_FAILURE"] as const;
export const FAILURE_REASONS = [...PROVIDER_FAILURE_REASONS, ...PREPARATION_REASONS] as const;
export const RETRY_STATUSES = ["NONE", "NOT_RECORDED", "OUTCOME_UNKNOWN", "RETRY_PREPARED", "SUPERSEDED", "CANCELLED",
  "RECOVERY_CLOSED", "CUSTOMER_RESPONDED", "CONTACT_RESTRICTED", "HUMAN_CONTROL", "DO_NOT_RETRY", "EXHAUSTED",
  "CONFIGURATION_UNAVAILABLE", "DISABLED_BY_CONFIG", "REPAIR_REQUIRED", "REVIEW_REQUIRED", "COOLDOWN", "AWAITING_REVALIDATION"] as const;
type RetryStatus = typeof RETRY_STATUSES[number];
type FailureReason = typeof FAILURE_REASONS[number];

type Intent = NonNullable<OutreachProjectionAttempt["deliveryRetryIntent"]> & {
  fundingReservationId: string;
  providerFailureCode: string | null;
  repairResolution: { providerFailureCode: string; disposition: string; resolvedAt: Date } | null;
  automaticRepairEvidence: readonly { providerFailureCode: string; resolvedAt: Date }[];
};
export type DeliveryAttempt = Omit<OutreachProjectionAttempt, "deliveryRetryIntent"> & {
  deliveryRetryIntent: Intent | null;
};
export type DeliveryConfig = {
  recoveryDeliveryMaxRetries: number; recoveryDeliveryTemporaryRetryDelayMinutes: number;
  recoveryDeliveryRateLimitRetryDelayMinutes: number; recoveryDeliveryMarketingRetryDelayMinutes: number;
  checkoutRecoveryLifetimeDays: number;
};
export interface DeliveryInput {
  recoveryId: string; conversationId: string | null; generation: number; lastExternalActivityAt: Date;
  recoveryStatus: string; completedAt: Date | null; expiredAt: Date | null; superseded: boolean;
  customerResponded: boolean; contactRestricted: boolean; humanControlled: boolean;
  config: DeliveryConfig | null; now: Date;
  attempts: readonly DeliveryAttempt[]; credits: ReadonlyMap<number, DeliveryCredit>;
}
export type DeliveryHistory = Omit<OutreachHistoryItem, "retryDecision" | "retryNotBeforeAt"> & {
  failureReason: FailureReason | null; credit: DeliveryCredit;
};
export type DeliverySlot = Omit<OutreachSlotProjection, "history"> & {
  retryStatus: RetryStatus;
  recordedNotBeforeAt: string | null;
  additionalAttemptsRecorded: number | null;
  additionalAttemptsRemaining: number | null;
  history: DeliveryHistory[];
};
export interface RecoveryDeliveryProjection {
  schemaVersion: 1; recoveryId: string; initial: DeliverySlot; followUp: DeliverySlot;
}

// Stable merchant-safe categories, not provider error strings. Keep in sync
// with Background's recovery-outreach-retry-policy; never use as admission.
const TEMPORARY = new Set(["2", "131000", "131016", "131057", "133004"]);
const RATE = new Set(["4", "80007", "130429", "131056"]);
const REPAIR = new Set(["100", "190", "10", "200", "368", "131005", "131008", "131009", "131030", "131031",
  "131042", "131045", "131047", "131048", "131051", "131052", "131053", "132000", "132001", "132005", "132007", "132012", "132015", "132016", "133010"]);
function failureReason(code: string | null | undefined): FailureReason {
  if (code === "131049") return "MARKETING_RESTRICTED";
  if (code === "131026") return "RECIPIENT_UNDELIVERABLE";
  if (code === "131050") return "MARKETING_OPT_OUT";
  if (code === "131021") return "PERMANENT_FAILURE";
  if (code && TEMPORARY.has(code)) return "TEMPORARY_SERVICE_FAILURE";
  if (code && RATE.has(code)) return "RATE_LIMITED";
  if (code && REPAIR.has(code)) return "SERVICE_CONFIGURATION";
  return "OTHER_FAILURE";
}
const integer = (n: unknown, min = 0): n is number => typeof n === "number" && Number.isInteger(n) && n >= min && n <= 2_147_483_647;
function validConfig(value: DeliveryConfig | null): value is DeliveryConfig {
  return !!value && integer(value.recoveryDeliveryMaxRetries) && integer(value.recoveryDeliveryTemporaryRetryDelayMinutes, 1) &&
    integer(value.recoveryDeliveryRateLimitRetryDelayMinutes, 1) && integer(value.recoveryDeliveryMarketingRetryDelayMinutes, 1440) &&
    integer(value.checkoutRecoveryLifetimeDays);
}

function retryStatus(input: DeliveryInput, slot: OutreachSlotProjection, attempt: DeliveryAttempt | undefined,
  current: OutreachHistoryItem | undefined, recorded: number | null): { status: RetryStatus; notBeforeAt: string | null } {
  const state = (status: RetryStatus, date: Date | null = null) => ({ status, notBeforeAt: date?.toISOString() ?? null });
  if (slot.state === "MISSING") return state("NONE");
  if (slot.state === "CONFLICT" || !attempt || !current || recorded === null) return state("OUTCOME_UNKNOWN");
  if (current.deliveryState === "NO_RECORDED_SUBMISSION" && !attempt.outboundMessageId) {
    if (attempt.failureCode === "CHECKOUT_RECOVERY_RECHECK_EXHAUSTED") return state("EXHAUSTED");
    if (attempt.failureCode === "CHECKOUT_RECOVERY_DISABLED" && input.recoveryStatus === "DETECTED") return state("RETRY_PREPARED");
  }
  if (current.deliveryState === "UNCONFIRMED") return state("OUTCOME_UNKNOWN");
  if (current.deliveryState !== "FAILED" && !(current.retry && current.deliveryState === "NO_RECORDED_SUBMISSION")) return state("NONE");
  const intent = attempt.deliveryRetryIntent;
  if (input.superseded || (intent && (intent.expectedGeneration !== input.generation ||
      intent.expectedLastExternalActivityAt.getTime() !== input.lastExternalActivityAt.getTime()))) return state("SUPERSEDED");
  if (intent?.cancelledAt || attempt.status === "CANCELLED") return state("CANCELLED");
  if (input.customerResponded || attempt.customerRespondedAt || input.recoveryStatus === "ENGAGED") return state("CUSTOMER_RESPONDED");
  if (!["DETECTED", "MESSAGE_SENT"].includes(input.recoveryStatus) || input.completedAt || input.expiredAt) return state("RECOVERY_CLOSED");
  if (input.contactRestricted) return state("CONTACT_RESTRICTED");
  if (input.humanControlled || attempt.initiatedBy === "HUMAN") return state("HUMAN_CONTROL");
  if (current.deliveryState === "FAILED" && !intent) return state("NOT_RECORDED");
  if (current.deliveryState === "FAILED" && intent && (intent.failedAttemptId !== attempt.id ||
      intent.failedMessageId !== attempt.outboundMessageId || intent.providerFailureCode !== attempt.outboundMessage?.providerFailureCode)) return state("OUTCOME_UNKNOWN");
  if (intent?.policy === "DO_NOT_RETRY") return state("DO_NOT_RETRY");
  if (attempt.trigger !== "INITIAL" && (attempt.trigger !== "NO_RESPONSE_FOLLOW_UP" || attempt.initiatedBy !== "AUTOMATION")) return state("NOT_RECORDED");
  if (!validConfig(input.config)) return state("CONFIGURATION_UNAVAILABLE");
  const config = input.config;
  const age = input.now.getTime() - input.lastExternalActivityAt.getTime();
  if (!Number.isSafeInteger(age) || age < 0) return state("OUTCOME_UNKNOWN");
  if (BigInt(age) >= BigInt(config.checkoutRecoveryLifetimeDays) * 86_400_000n) return state("RECOVERY_CLOSED");
  if (config.recoveryDeliveryMaxRetries === 0) return state("DISABLED_BY_CONFIG");
  if (current.deliveryState !== "FAILED") {
    if (attempt.status !== "PENDING" && attempt.status !== "CAPACITY_BLOCKED") return state("OUTCOME_UNKNOWN");
    return state(recorded <= config.recoveryDeliveryMaxRetries ? "RETRY_PREPARED" : "EXHAUSTED");
  }
  if (recorded >= config.recoveryDeliveryMaxRetries) return state("EXHAUSTED");
  if (!intent || attempt.status !== "FAILED" || attempt.outboundMessage?.senderType !== "AUTOMATION" ||
      intent.failedAttemptId !== attempt.id || intent.failedMessageId !== attempt.outboundMessageId ||
      intent.providerFailureCode !== attempt.outboundMessage.providerFailureCode) return state("OUTCOME_UNKNOWN");
  const code = intent.providerFailureCode;
  if (code && ["131021", "131026", "131050"].includes(code)) return state("DO_NOT_RETRY");
  const due = intent.notBeforeAt;
  const failedAt = attempt.outboundMessage.failedAt;
  if (!failedAt || (due && (!Number.isFinite(due.getTime()) || due < failedAt))) return state("OUTCOME_UNKNOWN");
  const resolution = intent.repairResolution;
  const resolved = !!resolution && resolution.providerFailureCode === intent.providerFailureCode &&
    resolution.resolvedAt >= failedAt && !!due && resolution.resolvedAt <= due;
  switch (intent.policy) {
    case "REPAIR_REQUIRED":
      if (!code || !REPAIR.has(code)) return state("REVIEW_REQUIRED");
      if (!(due && ((resolved && resolution.disposition === "REPAIR_VERIFIED") ||
          (!resolution && intent.providerFailureCode === "190" && intent.automaticRepairEvidence.some(evidence =>
            evidence.providerFailureCode === "190" && evidence.resolvedAt >= failedAt && evidence.resolvedAt <= due))))) return state("REPAIR_REQUIRED");
      break;
    case "REVIEW_REQUIRED":
      if (!code || code === "131049" || REPAIR.has(code) || TEMPORARY.has(code) || RATE.has(code)) return state("REVIEW_REQUIRED");
      if (!(due && resolved && resolution.disposition === "REVIEW_TEMPORARY")) return state("REVIEW_REQUIRED");
      break;
    case "PROVIDER_POLICY_HOLD":
      if (intent.providerFailureCode !== "131049") return state("REVIEW_REQUIRED");
      break;
    case "AFTER_COOLDOWN":
      if (!code || !(TEMPORARY.has(code) || RATE.has(code))) return state("REVIEW_REQUIRED");
      break;
    default: return state("OUTCOME_UNKNOWN");
  }
  // Stored lower bound only: current config, cross-merchant cooldown, sender,
  // consent, funding, worker enablement and repair evidence are rechecked by
  // Background. Never promise a send, even once the bound is in the past.
  if (!due) return state("OUTCOME_UNKNOWN");
  return state(due > input.now ? "COOLDOWN" : "AWAITING_REVALIDATION", due);
}

export function projectRecoveryDelivery(input: DeliveryInput): RecoveryDeliveryProjection | null {
  const base = projectRecoveryOutreach(input);
  if (!base) return null;
  const bySequence = new Map(input.attempts.map(attempt => [attempt.sequence, attempt]));
  const slot = (source: OutreachSlotProjection): DeliverySlot => {
    const current = source.history.find(item => item.sequence === source.currentSequence);
    const attempt = current ? bySequence.get(current.sequence) : undefined;
    const recorded = source.state === "CONFLICT" ? null : source.history.filter(item => item.retry).length;
    const remaining = recorded !== null && validConfig(input.config) ? Math.max(0, input.config.recoveryDeliveryMaxRetries - recorded) : null;
    const next = retryStatus(input, source, attempt, current, recorded);
    return {
      state: source.state, currentSequence: source.currentSequence, retryStatus: next.status,
      recordedNotBeforeAt: next.notBeforeAt, additionalAttemptsRecorded: recorded, additionalAttemptsRemaining: remaining,
      history: source.history.map(({ retryDecision: _decision, retryNotBeforeAt: _date, ...item }) => {
        const attempt = bySequence.get(item.sequence);
        const preparationFailure = attempt?.outboundMessageId === null && item.deliveryState === "NO_RECORDED_SUBMISSION"
          ? attempt.failureCode
          : null;
        return { ...item,
          failureReason: item.deliveryState === "FAILED"
            ? failureReason(attempt?.outboundMessage?.providerFailureCode)
            : preparationFailure && SETTING_FAILURES.has(preparationFailure)
              ? SETTING_DISABLED
              : preparationFailure === "OUTREACH_EVALUATION_DENIED" ? PREPARATION_DENIAL : null,
          credit: input.credits.get(item.sequence) ?? { state: "NOT_RECORDED", compensatedAt: null },
        };
      }),
    };
  };
  return { schemaVersion: 1, recoveryId: base.recoveryId, initial: slot(base.initial), followUp: slot(base.followUp) };
}

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const exact = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const member = (values: readonly string[], value: unknown) => typeof value === "string" && values.includes(value);
function dateOrNull(value: unknown): boolean {
  return value === null || (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
}
function validSlot(value: unknown): value is DeliverySlot {
  if (!object(value) || !exact(value, ["state", "currentSequence", "retryStatus", "recordedNotBeforeAt", "additionalAttemptsRecorded", "additionalAttemptsRemaining", "history"]) ||
      !member(RETRY_STATUSES, value.retryStatus) || !dateOrNull(value.recordedNotBeforeAt) ||
      ((value.retryStatus === "COOLDOWN" || value.retryStatus === "AWAITING_REVALIDATION") !== (value.recordedNotBeforeAt !== null)) ||
      !Array.isArray(value.history) || value.history.length > MAX_OUTREACH_HISTORY ||
      !(value.additionalAttemptsRemaining === null || integer(value.additionalAttemptsRemaining)) ||
      !(value.additionalAttemptsRecorded === null || integer(value.additionalAttemptsRecorded))) return false;
  if (value.state === "MISSING" && value.retryStatus !== "NONE" ||
      value.state === "CONFLICT" && value.retryStatus !== "OUTCOME_UNKNOWN") return false;
  if (value.state === "CONFLICT" ? value.additionalAttemptsRecorded !== null || value.additionalAttemptsRemaining !== null :
      value.additionalAttemptsRecorded !== value.history.filter(item => object(item) && item.retry === true).length) return false;
  if (value.retryStatus === "COOLDOWN" || value.retryStatus === "AWAITING_REVALIDATION") {
    if (value.state !== "CURRENT" || !value.history.some(item => object(item) && item.sequence === value.currentSequence && item.deliveryState === "FAILED")) return false;
  }
  return value.history.every(item => object(item) && exact(item, ["sequence", "retry", "initiatedBy", "attemptStatus", "deliveryState", "sentAt", "deliveredAt", "readAt", "failedAt", "failureReason", "credit"]) &&
    (item.deliveryState === "FAILED" ? member(PROVIDER_FAILURE_REASONS, item.failureReason) :
      item.failureReason === null || (item.deliveryState === "NO_RECORDED_SUBMISSION" && member(PREPARATION_REASONS, item.failureReason))) &&
    object(item.credit) && exact(item.credit, ["state", "compensatedAt"]) && member(CREDIT_STATES, item.credit.state) && dateOrNull(item.credit.compensatedAt) &&
    (["RESTORED_SPENDABLE", "HELD_FOR_REFUND", "HISTORICAL_ONLY"].includes(String(item.credit.state)) === (item.credit.compensatedAt !== null)));
}
/** Reject arbitrary data even if a future adapter accidentally returns it. */
export function isRecoveryDeliveryProjection(value: unknown): value is RecoveryDeliveryProjection {
  if (!object(value) || !exact(value, ["schemaVersion", "recoveryId", "initial", "followUp"]) || value.schemaVersion !== 1 ||
      !validSlot(value.initial) || !validSlot(value.followUp)) return false;
  const legacy = (slot: DeliverySlot) => ({ state: slot.state, currentSequence: slot.currentSequence,
    history: slot.history.map(({ failureReason: _reason, credit: _credit, ...item }) => ({ ...item, retryDecision: "NONE", retryNotBeforeAt: null })) });
  return isOutreachProjection({ schemaVersion: 1, recoveryId: value.recoveryId, initial: legacy(value.initial), followUp: legacy(value.followUp) });
}
