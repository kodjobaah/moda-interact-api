import { Prisma } from "@prisma/client";
import type { PendingDeliveryRetry } from "./contract.js";
import type { RecoveryListQuery } from "./query.js";

/** Read existing 24-hour Meta marketing holds. Background owns retry admission. */
export async function readPendingDeliveryRetries(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  shopId: string,
  query: RecoveryListQuery,
  now: Date,
): Promise<Map<string, PendingDeliveryRetry>> {
  const rows = await tx.$queryRaw<
    { id: string; nextAttemptAt: Date; attemptsMade: number }[]
  >(Prisma.sql`
    SELECT DISTINCT ON (r.id) r.id,
      GREATEST(i."notBeforeAt",
        (m."failedAt" AT TIME ZONE 'UTC') +
        make_interval(mins => cfg."recoveryDeliveryMarketingRetryDelayMinutes")
      ) AS "nextAttemptAt",
      (SELECT count(*)::int
       FROM "commerce"."RecoveryOutreachAttempt" sent
       JOIN "whatsapp"."ConversationMessage" outbound ON outbound.id = sent."outboundMessageId"
       WHERE sent."checkoutRecoveryId" = r.id AND outbound."conversationId" = c.id
         AND outbound.direction = 'OUTBOUND' AND outbound."providerMessageId" IS NOT NULL
      ) AS "attemptsMade"
    FROM "commerce"."CheckoutRecovery" r
    JOIN "commerce"."RecoveryOutreachAttempt" a ON a."checkoutRecoveryId" = r.id
    JOIN "commerce"."RecoveryOutreachRetryIntent" i ON i."failedAttemptId" = a.id
    JOIN "whatsapp"."Conversation" c ON c."checkoutRecoveryId" = r.id
    JOIN "whatsapp"."ConversationMessage" m ON m.id = i."failedMessageId"
      AND m.id = a."outboundMessageId" AND m."conversationId" = c.id
    JOIN "public"."BackgroundRuntimeConfig" cfg ON cfg.id = 'default'
    WHERE r."shopId" = ${shopId}
      AND r."detectedAt" >= ${query.start} AND r."detectedAt" < ${query.end}
      AND r.status IN ('DETECTED', 'MESSAGE_SENT')
      AND r."completedAt" IS NULL AND r."expiredAt" IS NULL
      AND r."admissionBlockReason" IS DISTINCT FROM 'WHATSAPP_RECIPIENT_SUPPRESSED'
      AND (r."lastExternalActivityAt" AT TIME ZONE 'UTC') <= ${now}
      AND (r."lastExternalActivityAt" AT TIME ZONE 'UTC') +
        make_interval(days => cfg."checkoutRecoveryLifetimeDays") > ${now}
      AND c.type = 'RECOVERY' AND (c."shopId" = r."shopId" OR c."shopId" IS NULL)
      AND c."controlMode" IS DISTINCT FROM 'HUMAN'
      AND c."lastInboundAt" IS NULL AND c."inboundVersion" = 0
      AND a.status = 'FAILED' AND a."customerRespondedAt" IS NULL
      AND a."initiatedBy" IS DISTINCT FROM 'HUMAN'
      AND (a.trigger = 'INITIAL' OR
           (a.trigger = 'NO_RESPONSE_FOLLOW_UP' AND a."initiatedBy" = 'AUTOMATION'))
      AND m.direction = 'OUTBOUND' AND m."senderType" = 'AUTOMATION'
      AND m.status = 'FAILED' AND m."providerMessageId" IS NOT NULL
      AND m."failedAt" IS NOT NULL AND m."deliveredAt" IS NULL AND m."readAt" IS NULL
      AND m."providerFailureCode" = '131049' AND i."providerFailureCode" = m."providerFailureCode"
      AND i.policy = 'PROVIDER_POLICY_HOLD' AND i."cancelledAt" IS NULL
      AND i."notBeforeAt" >= (m."failedAt" AT TIME ZONE 'UTC')
      AND i."expectedGeneration" = r.generation
      AND i."expectedLastExternalActivityAt" = (r."lastExternalActivityAt" AT TIME ZONE 'UTC')
      AND cfg."recoveryDeliveryMarketingRetryDelayMinutes" >= 1440
      AND (SELECT count(*) FROM "commerce"."RecoveryOutreachAttempt" retry
           WHERE retry."checkoutRecoveryId" = r.id AND retry.trigger = a.trigger
             AND retry.sequence >= 3) < cfg."recoveryDeliveryMaxRetries"
      AND NOT EXISTS (
        SELECT 1 FROM "commerce"."RecoveryOutreachAttempt" successor
        WHERE successor."checkoutRecoveryId" = r.id AND successor.trigger = a.trigger
          AND successor.sequence > a.sequence
      )
      AND NOT EXISTS (
        SELECT 1 FROM "commerce"."CheckoutRecovery" newer
        WHERE newer."shopId" = r."shopId" AND newer."checkoutToken" = r."checkoutToken"
          AND newer.generation > r.generation
      )
      AND NOT EXISTS (
        SELECT 1 FROM "whatsapp"."ConversationMessage" inbound
        WHERE inbound."conversationId" = c.id AND inbound.direction = 'INBOUND'
          AND inbound."senderType" = 'CUSTOMER'
      )
    ORDER BY r.id, "nextAttemptAt" ASC
  `);
  return new Map(
    rows.map(({ id, nextAttemptAt, attemptsMade }) => [
      id,
      { nextAttemptAt: nextAttemptAt.toISOString(), attemptsMade },
    ]),
  );
}
