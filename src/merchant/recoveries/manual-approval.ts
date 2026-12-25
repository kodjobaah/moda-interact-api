import { Prisma, type PrismaClient } from "@prisma/client";
import { projectRecoveryCustomer } from "./customer-display.js";
import { latestCheckoutCycle } from "./checkout-cycle-list.js";

type Database = Pick<PrismaClient, "$queryRaw">;
const PAGE_SIZE = 25;

const approvalCustomerFields = Prisma.sql`
  , c.id AS "customerId"
  , r."checkoutContactSnapshot"->>'firstName' AS "firstName"
  , r."checkoutContactSnapshot"->>'lastName' AS "lastName"
  , r."checkoutContactSnapshot"->>'email' AS email
`;

const approvalPhoneField = Prisma.sql`
  , r."checkoutContactSnapshot"->>'phone' AS phone
`;

const capacityRetryEligible = Prisma.sql`
  EXISTS (
    SELECT 1 FROM "commerce"."RecoveryOutreachAttempt" a
    WHERE a."checkoutRecoveryId" = r.id AND a.sequence = 1 AND a.status = 'CAPACITY_BLOCKED'
      AND a."sentAt" IS NULL AND a."outboundMessageId" IS NULL
      AND (r."manualApprovalGrantedAt" IS NULL OR a."updatedAt" > r."manualApprovalGrantedAt")
  )
`;

export async function readManualApprovals(
  db: Database,
  shopId: string,
  page: number,
  includeCustomer = false,
  includePhone = false,
  groupCycles = false,
) {
  const showPhone = includeCustomer && includePhone;
  const [settings, rows] = await Promise.all([
    db.$queryRaw<{ enabled: boolean }[]>`
      SELECT "manualRecoveryApproval" AS enabled FROM "commerce"."Shop"
      WHERE id = ${shopId} AND status = 'ACTIVE'
    `,
    db.$queryRaw<
      {
        id: string;
        detectedAt: Date;
        amount: string | null;
        currency: string | null;
        cycle?: number;
        lineItems: unknown;
        customerId?: string | null;
        firstName?: string | null;
        lastName?: string | null;
        email?: string | null;
        phone?: string | null;
      }[]
    >`
      SELECT r.id, r."detectedAt", r."totalPrice"::text AS amount, r.currency, r."lineItems"
        ${groupCycles ? Prisma.sql`, r.generation AS cycle` : Prisma.empty}
        ${includeCustomer ? approvalCustomerFields : Prisma.empty}
        ${showPhone ? approvalPhoneField : Prisma.empty}
      FROM "commerce"."CheckoutRecovery" r
      ${includeCustomer ? Prisma.sql`LEFT JOIN "commerce"."Customer" c
        ON c.id = r."customerId" AND c."shopId" = r."shopId"` : Prisma.empty}
      WHERE r."shopId" = ${shopId} AND r.status = 'DETECTED'
        ${groupCycles ? Prisma.sql`AND ${latestCheckoutCycle}` : Prisma.empty}
        AND ((r."manualApprovalRequestedAt" IS NOT NULL AND r."manualApprovalGrantedAt" IS NULL)
          OR (${capacityRetryEligible}))
      ORDER BY r."detectedAt" DESC, r.id DESC
      LIMIT ${PAGE_SIZE + 1} OFFSET ${(page - 1) * PAGE_SIZE}
    `,
  ]);
  if (!settings.length) return null;
  return {
    enabled: settings[0]!.enabled,
    page,
    hasNext: rows.length > PAGE_SIZE,
    items: rows.slice(0, PAGE_SIZE).map(({ lineItems, customerId, firstName, lastName, email, phone, ...row }) => ({
      ...row,
      detectedAt: row.detectedAt.toISOString(),
      ...(includeCustomer ? {
        customer: customerId ? {
          ...projectRecoveryCustomer({
            firstName: firstName ?? null,
            lastName: lastName ?? null,
            email: email ?? null,
          }),
          ...(showPhone ? { phone: phone?.trim().slice(0, 64) || null } : {}),
        } : null,
      } : {}),
      titles: Array.isArray(lineItems)
        ? lineItems
            .flatMap((item: unknown) => {
              if (
                !item ||
                typeof item !== "object" ||
                !("title" in item) ||
                typeof item.title !== "string" ||
                !item.title.trim()
              )
                return [];
              const quantity = "quantity" in item ? item.quantity : null;
              const name = item.title.trim().slice(0, 160);
              return [
                typeof quantity === "number" &&
                Number.isSafeInteger(quantity) &&
                quantity > 0
                  ? String(quantity) + " × " + name
                  : name,
              ];
            })
            .slice(0, 100)
        : [],
    })),
  };
}

export async function setManualApprovalMode(
  db: Database,
  shopId: string,
  enabled: boolean,
) {
  const rows = await db.$queryRaw<{ id: string }[]>`
    UPDATE "commerce"."Shop" SET "manualRecoveryApproval" = ${enabled}
    WHERE id = ${shopId} AND status = 'ACTIVE'
    RETURNING id
  `;
  return rows.length === 1;
}

export async function approveManualRecovery(
  db: Database,
  shopId: string,
  recoveryIds: readonly string[],
) {
  const rows = await db.$queryRaw<{ id: string }[]>`
    WITH requested AS (
      SELECT DISTINCT jsonb_array_elements_text(${JSON.stringify(recoveryIds)}::jsonb) AS id
    ), eligible AS (
      SELECT r.id, COALESCE((${capacityRetryEligible}), false) AS "capacityRetry"
      FROM "commerce"."CheckoutRecovery" r
      JOIN requested ON requested.id = r.id
      JOIN "commerce"."Shop" s ON s.id = r."shopId"
      WHERE r."shopId" = ${shopId} AND s.status = 'ACTIVE' AND r.status = 'DETECTED'
        AND (r."manualApprovalRequestedAt" IS NOT NULL OR (${capacityRetryEligible}))
      ORDER BY r.id
      FOR UPDATE OF r
    )
    UPDATE "commerce"."CheckoutRecovery" r
    SET "manualApprovalRequestedAt" = COALESCE(r."manualApprovalRequestedAt", CURRENT_TIMESTAMP),
        "manualApprovalGrantedAt" = CASE WHEN eligible."capacityRetry" THEN CURRENT_TIMESTAMP
          ELSE COALESCE(r."manualApprovalGrantedAt", CURRENT_TIMESTAMP) END,
        "manualApprovalQueuedAt" = CASE WHEN eligible."capacityRetry" THEN NULL
          ELSE r."manualApprovalQueuedAt" END
    FROM eligible
    WHERE r.id = eligible.id
      AND (SELECT count(*) FROM eligible) = (SELECT count(*) FROM requested)
    RETURNING r.id
  `;
  return rows.length;
}
