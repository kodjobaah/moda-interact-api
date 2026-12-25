import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { PendingDeliveryRetry } from "./contract.js";
import type { RecoveryListQuery } from "./query.js";

export const pendingInitialDeliveryHeader = "x-moda-pending-initial-delivery";
export type ReadWooInitialDueTimes = (
  jobIds: readonly string[],
) => Promise<readonly (number | null)[]>;

export function wooInitialDeliveryJobId(
  recoveryId: string,
  attemptId: string,
  approvedAtMs?: number,
) {
  // Matches the Background worker's woo-recovery-initial-v1 job identity.
  const digest = createHash("sha256")
    .update(recoveryId)
    .update("\0")
    .update(attemptId)
    .digest("hex");
  const base = `woo-initial-${digest}`;
  return approvedAtMs === undefined ? base : `${base}-${approvedAtMs}`;
}

/** Show an existing queue delay backed by recipient marketing failure evidence.
 * This is a merchant read, never a new send or an eligibility decision. */
export async function readPendingInitialDeliveries(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  shopId: string,
  query: RecoveryListQuery,
  now: Date,
  readDueTimes: ReadWooInitialDueTimes,
): Promise<Map<string, PendingDeliveryRetry>> {
  const candidates = await tx.$queryRaw<
    {
      recoveryId: string;
      attemptId: string;
      manualApprovalGrantedAt: Date | null;
      holdUntil: Date;
    }[]
  >(Prisma.sql`
    SELECT r.id AS "recoveryId", initial.id AS "attemptId",
      r."manualApprovalGrantedAt", MAX(GREATEST(
      hold."notBeforeAt",
      GREATEST(failed."failedAt" AT TIME ZONE 'UTC', failed."providerDispatchAdmittedAt") +
        make_interval(mins => cfg."recoveryDeliveryMarketingRetryDelayMinutes")
    )) AS "holdUntil"
    FROM "commerce"."CheckoutRecovery" r
    JOIN "commerce"."RecoveryOutreachAttempt" initial ON initial."checkoutRecoveryId" = r.id
    JOIN "commerce"."RecoveryOutreachAttempt" prior
      ON prior.recipient IN (ltrim(initial.recipient, '+'), '+' || ltrim(initial.recipient, '+'))
      AND prior."checkoutRecoveryId" <> r.id
    JOIN "whatsapp"."ConversationMessage" failed ON failed.id = prior."outboundMessageId"
    JOIN "whatsapp"."Conversation" prior_conversation ON prior_conversation.id = failed."conversationId"
      AND prior_conversation."checkoutRecoveryId" = prior."checkoutRecoveryId"
    LEFT JOIN "whatsapp"."RecoveryRecipientMarketingClearance" clearance
      ON clearance."failedMessageId" = failed.id
      AND clearance."failedAt" = (failed."failedAt" AT TIME ZONE 'UTC')
    LEFT JOIN "commerce"."RecoveryOutreachRetryIntent" hold ON hold."failedAttemptId" = prior.id
      AND hold."failedMessageId" = failed.id AND hold."providerFailureCode" = '131049'
    LEFT JOIN "whatsapp"."ConversationMessage" current_message
      ON current_message.id = initial."outboundMessageId"
    JOIN "public"."BackgroundRuntimeConfig" cfg ON cfg.id = 'default'
    WHERE r."shopId" = ${shopId}
      AND r."detectedAt" >= ${query.start} AND r."detectedAt" < ${query.end}
      AND r.status = 'DETECTED' AND r."messageSentAt" IS NULL
      AND r."completedAt" IS NULL AND r."expiredAt" IS NULL
      AND r."admissionBlockReason" IS DISTINCT FROM 'WHATSAPP_RECIPIENT_SUPPRESSED'
      AND initial.sequence = 1 AND initial.trigger = 'INITIAL' AND initial.status = 'PENDING'
      AND initial."sentAt" IS NULL AND initial."customerRespondedAt" IS NULL
      AND current_message."providerMessageId" IS NULL AND current_message."sentAt" IS NULL
      AND current_message."providerDispatchAdmittedAt" IS NULL
      AND (current_message.status IS NULL OR current_message.status = 'PENDING')
      AND failed.direction = 'OUTBOUND' AND failed.status = 'FAILED'
      AND failed."providerMessageId" IS NOT NULL AND failed."failedAt" IS NOT NULL
      AND failed."deliveredAt" IS NULL AND failed."readAt" IS NULL
      AND failed."providerFailureCode" = '131049' AND clearance."failedMessageId" IS NULL
      AND cfg."recoveryDeliveryMarketingRetryDelayMinutes" >= 1440
      AND NOT EXISTS (
        SELECT 1 FROM "commerce"."CheckoutRecovery" newer
        WHERE newer."shopId" = r."shopId" AND newer."checkoutToken" = r."checkoutToken"
          AND newer.generation > r.generation
      )
    GROUP BY r.id, initial.id
  `);
  const held = candidates.filter(({ holdUntil }) => holdUntil > now);
  if (held.length === 0) return new Map();
  const jobs = held.flatMap(
    ({ recoveryId, attemptId, holdUntil, manualApprovalGrantedAt }) => {
      const target = { recoveryId, holdUntil };
      const legacy = {
        ...target,
        id: wooInitialDeliveryJobId(recoveryId, attemptId),
      };
      if (!manualApprovalGrantedAt) return [legacy];

      return [
        {
          ...target,
          id: wooInitialDeliveryJobId(
            recoveryId,
            attemptId,
            manualApprovalGrantedAt.getTime(),
          ),
        },
        legacy,
      ];
    },
  );
  const dueTimes = await readDueTimes(jobs.map(({ id }) => id));
  const deliveries = new Map<string, PendingDeliveryRetry>();
  for (const [index, { recoveryId, holdUntil }] of jobs.entries()) {
    if (deliveries.has(recoveryId)) continue;
    const dueAt = dueTimes[index];
    if (
      typeof dueAt !== "number" ||
      !Number.isSafeInteger(dueAt) ||
      dueAt <= now.getTime() ||
      dueAt > holdUntil.getTime()
    )
      continue;
    deliveries.set(recoveryId, {
      nextAttemptAt: new Date(dueAt).toISOString(),
      attemptsMade: 0,
      reason: "RECIPIENT_COOLDOWN",
    });
  }
  return deliveries;
}
