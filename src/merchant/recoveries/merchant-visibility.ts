import type { Prisma } from "@prisma/client";

export const confirmedOutboundMessage: Prisma.ConversationMessageWhereInput = {
  direction: "OUTBOUND",
  status: { in: ["SENT", "DELIVERED", "READ"] },
  providerMessageId: { not: null },
  sentAt: { not: null },
  failedAt: null,
};

/** The provider message also covers sends recorded before recovery finalization. */
export function merchantRecoveryWithSentMessage(
  shopId: string,
): Prisma.CheckoutRecoveryWhereInput {
  return {
    NOT: { status: "DETECTED" },
    OR: [
      { messageSentAt: { not: null } },
      {
        conversation: {
          is: {
            OR: [{ shopId }, { shopId: null }],
            messages: { some: confirmedOutboundMessage },
          },
        },
      },
    ],
  };
}

/** Retain cancelled Woo recoveries when an outbound submission was recorded,
 * including messages the provider subsequently failed to deliver. */
export const merchantVisibleWooRecovery: Prisma.CheckoutRecoveryWhereInput = {
  OR: [
    { status: { not: "CANCELLED" } },
    { messageSentAt: { not: null } },
    { outreachAttempts: { some: { sentAt: { not: null } } } },
    {
      conversation: {
        is: {
          messages: {
            some: {
              direction: "OUTBOUND",
              OR: [
                { providerMessageId: { not: null } },
                { sentAt: { not: null } },
              ],
            },
          },
        },
      },
    },
  ],
};
