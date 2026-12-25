import { Prisma, type PrismaClient } from "@prisma/client";
import { RecoveryListIntegrityError } from "./contract.js";
import type { RecoveryListQuery } from "./query.js";

export const checkoutCyclesHeader = "x-moda-recovery-checkout-cycles";

// The outer record is always aliased as r. Check every cycle, including
// newer cycles outside the date or status filters.
export const latestCheckoutCycle = Prisma.sql`NOT EXISTS (
  SELECT 1 FROM "commerce"."CheckoutRecovery" newer
  WHERE newer."shopId" = r."shopId" AND newer."checkoutToken" = r."checkoutToken"
    AND newer.generation > r.generation
)`;

const delivered = Prisma.sql`m."providerMessageId" IS NOT NULL AND (
  (m.status IN ('DELIVERED', 'READ') AND m."deliveredAt" IS NOT NULL)
  OR (m.status = 'READ' AND m."readAt" IS NOT NULL)
)`;

const failed = Prisma.sql`m."providerMessageId" IS NOT NULL AND m.status = 'FAILED'
  AND m."failedAt" IS NOT NULL AND m."deliveredAt" IS NULL AND m."readAt" IS NULL`;

// These are the grouped-list counterparts to the merchant visibility filters.
function hasOutboundMessage(predicate: Prisma.Sql) {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM "whatsapp"."Conversation" c
    JOIN "whatsapp"."ConversationMessage" m ON m."conversationId" = c.id
    WHERE c."checkoutRecoveryId" = r.id AND (c."shopId" = r."shopId" OR c."shopId" IS NULL)
      AND m.direction = 'OUTBOUND' AND (${predicate})
  )`;
}

function hasOutreach(predicate: Prisma.Sql) {
  return hasOutboundMessage(Prisma.sql`(${predicate}) AND (
    EXISTS (
      SELECT 1 FROM "commerce"."RecoveryOutreachAttempt" a
      JOIN "commerce"."CheckoutRecovery" owner ON owner.id = a."checkoutRecoveryId"
      WHERE a."outboundMessageId" = m.id AND owner."shopId" = r."shopId"
    ) OR (m."senderType" = 'AUTOMATION' AND NOT EXISTS (
      SELECT 1 FROM "commerce"."RecoveryOutreachAttempt" a WHERE a."checkoutRecoveryId" = r.id
    ))
  )`);
}

const sendEvidence = Prisma.sql`(
  m."providerMessageId" IS NOT NULL OR m."sentAt" IS NOT NULL
  OR (m.status = 'PENDING' AND m."providerDispatchAdmittedAt" IS NOT NULL)
  OR EXISTS (
    SELECT 1 FROM "whatsapp"."ConversationDeliveryPart" p WHERE p."messageId" = m.id
      AND (p."providerMessageId" IS NOT NULL OR p."acknowledgedAt" IS NOT NULL
        OR p.state IN ('ADMITTED', 'UNKNOWN'))
  )
)`;

function deliveryPredicate(
  query: RecoveryListQuery,
  pendingIds: readonly string[],
) {
  const pending = Prisma.sql`r.id IN (SELECT jsonb_array_elements_text(${JSON.stringify(pendingIds)}::jsonb))`;
  switch (query.delivery) {
    case "confirmed":
      return hasOutreach(delivered);
    case "failed":
      return Prisma.sql`${hasOutreach(failed)} AND NOT ${hasOutreach(delivered)} AND NOT ${pending}`;
    case "pending":
      return Prisma.sql`${pending} AND NOT ${hasOutreach(delivered)}`;
    case "history":
      return Prisma.sql`r.status = 'CANCELLED' AND r."messageSentAt" IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM "commerce"."RecoveryOutreachAttempt" a
          LEFT JOIN "whatsapp"."ConversationMessage" m ON m.id = a."outboundMessageId"
          WHERE a."checkoutRecoveryId" = r.id AND (
            a."sentAt" IS NOT NULL OR (m.direction = 'OUTBOUND' AND ${sendEvidence})
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM "whatsapp"."Conversation" c
          JOIN "whatsapp"."ConversationMessage" m ON m."conversationId" = c.id
          WHERE c."checkoutRecoveryId" = r.id AND m.direction = 'OUTBOUND' AND ${sendEvidence}
        )`;
    default:
      return Prisma.sql`r.status <> 'DETECTED' AND (
        r."messageSentAt" IS NOT NULL OR ${hasOutboundMessage(Prisma.sql`
          m.status IN ('SENT', 'DELIVERED', 'READ') AND m."providerMessageId" IS NOT NULL
          AND m."sentAt" IS NOT NULL AND m."failedAt" IS NULL
        `)}
      )`;
  }
}

export async function readLatestCheckoutCyclePage(
  db: Pick<PrismaClient, "$queryRaw">,
  shopId: string,
  query: RecoveryListQuery,
  pendingIds: readonly string[],
) {
  const status =
    query.status === "all"
      ? Prisma.empty
      : query.status === "ongoing"
        ? Prisma.sql`AND r.status IN ('DETECTED', 'MESSAGE_SENT', 'ENGAGED')`
        : Prisma.sql`AND r.status = ${query.status}::"commerce"."CheckoutRecoveryStatus"`;
  const search = query.q
    ? Prisma.sql`AND EXISTS (
        SELECT 1 FROM "commerce"."Customer" c
        WHERE c.id = r."customerId" AND c."shopId" = r."shopId"
          AND ${Prisma.join(
            query.q.split(/\s+/u).map((word) => {
              // Keep the legacy Prisma contains/ILIKE search semantics.
              const pattern = `%${word}%`;
              return Prisma.sql`(
                (r."checkoutContactSnapshot"->>'firstName') ILIKE ${pattern}
                OR (r."checkoutContactSnapshot"->>'lastName') ILIKE ${pattern}
                OR (r."checkoutContactSnapshot"->>'email') ILIKE ${pattern}
              )`;
            }),
            " AND ",
          )}
      )`
    : Prisma.empty;
  const filter = Prisma.sql`
    FROM "commerce"."CheckoutRecovery" r
    WHERE r."shopId" = ${shopId} AND r."detectedAt" >= ${query.start} AND r."detectedAt" < ${query.end}
      AND ${latestCheckoutCycle} AND (${deliveryPredicate(query, pendingIds)}) ${status} ${search}
  `;
  const [count] = await db.$queryRaw<
    { total: bigint }[]
  >`SELECT count(*) AS total ${filter}`;
  const total = Number(count?.total);
  if (!Number.isSafeInteger(total) || total < 0)
    throw new RecoveryListIntegrityError();
  const page = Math.min(
    query.page,
    Math.max(1, Math.ceil(total / query.pageSize)),
  );
  const rows = total
    ? await db.$queryRaw<{ id: string; cycle: number }[]>`
        SELECT r.id, r.generation AS cycle ${filter}
        ORDER BY r."detectedAt" DESC, r.id DESC
        LIMIT ${query.pageSize} OFFSET ${(page - 1) * query.pageSize}
      `
    : [];
  return { total, page, rows };
}
