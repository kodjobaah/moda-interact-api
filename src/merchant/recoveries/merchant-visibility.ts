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

function merchantRecoveryWithOutreachMessage(
  shopId: string,
  message: Prisma.ConversationMessageWhereInput,
): Prisma.CheckoutRecoveryWhereInput {
  const conversationWithMessage = (
    outreach: Prisma.ConversationMessageWhereInput,
  ): Prisma.ConversationNullableScalarRelationFilter => ({
    is: {
      OR: [{ shopId }, { shopId: null }],
      messages: { some: { ...message, ...outreach, direction: "OUTBOUND" } },
    },
  });
  return {
    OR: [
      {
        conversation: conversationWithMessage({
          recoveryOutreachAttempt: { is: { checkoutRecovery: { shopId } } },
        }),
      },
      {
        // Older automated sends may predate durable outreach attempt rows.
        outreachAttempts: { none: {} },
        conversation: conversationWithMessage({ senderType: "AUTOMATION" }),
      },
    ],
  };
}

export function merchantRecoveryWithDeliveredOutreach(
  shopId: string,
): Prisma.CheckoutRecoveryWhereInput {
  return merchantRecoveryWithOutreachMessage(shopId, {
    providerMessageId: { not: null },
    OR: [
      { status: { in: ["DELIVERED", "READ"] }, deliveredAt: { not: null } },
      { status: "READ", readAt: { not: null } },
    ],
  });
}

export function merchantRecoveryWithFailedDelivery(
  shopId: string,
): Prisma.CheckoutRecoveryWhereInput {
  // A failed provider message is independent of the checkout's lifecycle.
  return merchantRecoveryWithOutreachMessage(shopId, {
    providerMessageId: { not: null },
    status: "FAILED",
    failedAt: { not: null },
    deliveredAt: null,
    readAt: null,
  });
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

const outboundSendEvidence: Prisma.ConversationMessageWhereInput = {
  direction: "OUTBOUND",
  OR: [
    { providerMessageId: { not: null } },
    { sentAt: { not: null } },
    // An admitted dispatch may have reached WhatsApp before its result was persisted.
    { status: "PENDING", providerDispatchAdmittedAt: { not: null } },
    {
      deliveryParts: {
        some: {
          OR: [
            { providerMessageId: { not: null } },
            { acknowledgedAt: { not: null } },
            { state: { in: ["ADMITTED", "UNKNOWN"] } },
          ],
        },
      },
    },
  ],
};

// Pre-send resumption is persisted as CANCELLED with a CHECKOUT_RESUMED reason.
export const merchantCheckoutHistory: Prisma.CheckoutRecoveryWhereInput = {
  status: "CANCELLED",
  messageSentAt: null,
  outreachAttempts: {
    none: {
      OR: [
        { sentAt: { not: null } },
        { outboundMessage: { is: outboundSendEvidence } },
      ],
    },
  },
  OR: [
    { conversation: { is: null } },
    { conversation: { is: { messages: { none: outboundSendEvidence } } } },
  ],
};
