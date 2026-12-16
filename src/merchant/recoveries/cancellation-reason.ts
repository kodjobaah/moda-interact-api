import type { Prisma } from "@prisma/client";

const reasons = {
  CHECKOUT_RESUMED: "CHECKOUT_RESUMED",
  "woo-order-cancelled": "ORDER_CANCELLED",
  "Checkout completed": "CHECKOUT_ALREADY_COMPLETED",
  "Checkout lookup not-found": "CHECKOUT_NOT_FOUND",
  CHECKOUT_RECOVERY_RECHECK_EXHAUSTED: "CHECKOUT_VERIFICATION_EXHAUSTED",
  UNSENT_TEST_OUTREACH: "TEST_RECOVERY_CANCELLED",
} as const;

export type RecoveryCancellationReason = (typeof reasons)[keyof typeof reasons];
export const cancellationReasonHeader = "x-moda-recovery-cancellation-reason";

export const cancellationHistorySelect = {
  where: { toStatus: "CANCELLED" },
  orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
  take: 1,
  select: { reason: true },
} satisfies Prisma.CheckoutRecovery$statusHistoryArgs;

export function projectCancellationReason(row: {
  status: string;
  statusHistory?: readonly { reason: string | null }[];
}): { cancellationReason?: RecoveryCancellationReason } {
  const reason = row.statusHistory?.[0]?.reason;
  return row.status === "CANCELLED" && reason && Object.hasOwn(reasons, reason)
    ? { cancellationReason: reasons[reason as keyof typeof reasons] }
    : {};
}

export function hasValidCancellationReason(
  row: Record<string, unknown>,
): boolean {
  return (
    !Object.hasOwn(row, "cancellationReason") ||
    (row.status === "CANCELLED" &&
      Object.values(reasons).some(
        (reason) => reason === row.cancellationReason,
      ))
  );
}
