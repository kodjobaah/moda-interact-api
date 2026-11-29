/** Merchant-visible credit evidence. No financial action or balance inference. */
export const CREDIT_STATES = ["NOT_RECORDED", "UNKNOWN", "RESERVED", "AMBIGUOUS", "RELEASED",
  "DEBIT_RECORDED", "RESTORED_SPENDABLE", "HELD_FOR_REFUND", "HISTORICAL_ONLY"] as const;
export type CreditState = typeof CREDIT_STATES[number];
export type DeliveryCredit = { state: CreditState; compensatedAt: string | null };

export type CreditEvent = {
  id: string; shopId: string; provider: string; metric: string; quantity: { toString(): string };
  idempotencyKey: string; sourceType: string | null; sourceId: string | null;
  correctionOfUsageEventId: string | null; billingPeriodId: string | null;
};
export type CreditReservation = {
  id: string; shopId: string; sourceKey: string; quantity: number; status: string;
  billingPeriodEntitlementCounterId: string | null;
  billingPeriodEntitlementCounter: { shopId: string; billingPeriodId: string; counter: string } | null;
  counter: { shopId: string; counter: string } | null;
  purchasedCreditPurchaseId: string | null; purchasedCreditPurchase: { shopId: string } | null;
  promotionalCreditGrantId: string | null; promotionalCreditGrant: { shopId: string } | null;
  committedUsageEventId: string | null; committedUsageEvent: CreditEvent | null;
  compensationUsageEventId: string | null; compensationUsageEvent: CreditEvent | null;
  compensationReason: string | null; compensationDisposition: string | null; compensatedAt: Date | null;
};

type Scope = { shopId: string; platform: "SHOPIFY" | "WOOCOMMERCE"; logicalKey: string; expectedReservationId: string | null };
const credit = (state: CreditState, compensatedAt: Date | null = null): DeliveryCredit => ({ state, compensatedAt: compensatedAt?.toISOString() ?? null });

/** The canonical source is computed from the owned attempt, not inferred from
 * the customer's phone, plan or balance. Paid sources include their period.
 * Contradictory evidence must never claim a spendable credit was restored. */
export function isExactCreditSource(row: CreditReservation, scope: Scope): boolean {
  if (row.shopId !== scope.shopId) return false;
  if (row.billingPeriodEntitlementCounterId !== null) {
    const period = row.billingPeriodEntitlementCounter;
    return !!period && period.shopId === scope.shopId && period.counter === "INCLUDED_RECOVERY_CREDITS" &&
      row.sourceKey === `paid-included:${period.billingPeriodId}:${scope.logicalKey}`;
  }
  return row.sourceKey === scope.logicalKey && row.billingPeriodEntitlementCounter === null;
}

function sourceType(row: CreditReservation, shopId: string): string | null {
  const counter = row.counter;
  if (row.billingPeriodEntitlementCounterId !== null) {
    return !counter && !row.purchasedCreditPurchaseId && !row.promotionalCreditGrantId ? "PAID_RECOVERY_CONVERSATION" : null;
  }
  if (row.purchasedCreditPurchaseId) {
    return !row.promotionalCreditGrantId && counter?.shopId === shopId && counter.counter === "PURCHASED_RECOVERY_CREDITS" &&
      row.purchasedCreditPurchase?.shopId === shopId ? "PURCHASED_RECOVERY_CREDITS" : null;
  }
  if (row.promotionalCreditGrantId) {
    return !counter && row.promotionalCreditGrant?.shopId === shopId ? "PROMOTIONAL_RECOVERY_CREDITS" : null;
  }
  return counter?.shopId === shopId && counter.counter === "LIFETIME_FREE_RECOVERY_CREDITS" ? "FREE_RECOVERY_RESERVATION" : null;
}

export function projectDeliveryCredit(rows: readonly CreditReservation[], scope: Scope,
  debitKey: (sourceKey: string) => string): DeliveryCredit {
  const matches = rows.filter(row => row.shopId === scope.shopId && (row.sourceKey === scope.logicalKey ||
    (row.sourceKey.startsWith("paid-included:") && row.sourceKey.endsWith(`:${scope.logicalKey}`))));
  if (matches.length === 0) return credit(scope.expectedReservationId ? "UNKNOWN" : "NOT_RECORDED");
  const row = matches[0]!;
  if (matches.length !== 1 || !isExactCreditSource(row, scope) || row.quantity !== 1 ||
      (scope.expectedReservationId !== null && scope.expectedReservationId !== row.id)) return credit("UNKNOWN");
  const type = sourceType(row, scope.shopId);
  if (!type) return credit("UNKNOWN");
  const hasCorrection = row.compensationUsageEventId !== null || row.compensationUsageEvent !== null ||
    row.compensationReason !== null || row.compensationDisposition !== null || row.compensatedAt !== null;
  const debit = row.committedUsageEvent;
  if (row.status !== "COMMITTED") {
    if (hasCorrection || debit || row.committedUsageEventId) return credit("UNKNOWN");
    if (row.status === "RESERVED" || row.status === "AMBIGUOUS" || row.status === "RELEASED") return credit(row.status);
    return credit("UNKNOWN");
  }
  if (!debit || debit.id !== row.committedUsageEventId || debit.shopId !== scope.shopId ||
      debit.provider !== scope.platform || debit.metric !== "RECOVERY_CONVERSATION" || debit.quantity.toString() !== "1" ||
      debit.correctionOfUsageEventId !== null || debit.sourceType !== type ||
      debit.sourceId !== (type === "PAID_RECOVERY_CONVERSATION" ? row.sourceKey : row.id) ||
      debit.idempotencyKey !== debitKey(row.sourceKey) ||
      (type === "PAID_RECOVERY_CONVERSATION" && debit.billingPeriodId !== row.billingPeriodEntitlementCounter?.billingPeriodId)) return credit("UNKNOWN");
  if (!hasCorrection) return credit("DEBIT_RECORDED");
  const correction = row.compensationUsageEvent;
  if (!correction || correction.id !== row.compensationUsageEventId || correction.shopId !== scope.shopId ||
      correction.provider !== debit.provider || correction.metric !== debit.metric || correction.quantity.toString() !== "-1" ||
      correction.billingPeriodId !== debit.billingPeriodId || correction.correctionOfUsageEventId !== debit.id ||
      correction.sourceId !== row.id || correction.sourceType !== "RECOVERY_UNDELIVERABLE_COMPENSATION" ||
      correction.idempotencyKey !== `arch028-undelivered:${row.id}` ||
      !row.compensatedAt || !Number.isFinite(row.compensatedAt.getTime()) ||
      !["WHATSAPP_DELIVERY_FAILED", "WHATSAPP_RECIPIENT_UNDELIVERABLE"].includes(row.compensationReason ?? "")) return credit("UNKNOWN");
  switch (row.compensationDisposition) {
    case "RESTORED_SPENDABLE": case "HELD_FOR_REFUND": case "HISTORICAL_ONLY":
      return credit(row.compensationDisposition, row.compensatedAt);
    default: return credit("UNKNOWN");
  }
}
