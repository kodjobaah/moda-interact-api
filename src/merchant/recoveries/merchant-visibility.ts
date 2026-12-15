import type { Prisma } from "@prisma/client";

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
