import {
  approveManualRecovery,
  readManualApprovals,
  setManualApprovalMode,
} from "./manual-approval.js";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { WooInstallationPrincipal } from "../../auth/woo-installation/principal.js";
import {
  merchantCheckoutHistory,
  merchantRecoveryWithDeliveredOutreach,
  merchantRecoveryWithFailedDelivery,
  merchantRecoveryWithSentMessage,
} from "./merchant-visibility.js";
import { projectRecoveryCustomer } from "./customer-display.js";
import { readLatestCheckoutCyclePage } from "./checkout-cycle-list.js";
import { readPendingDeliveryRetries } from "./pending-delivery.js";
import {
  readPendingInitialDeliveries,
  type ReadWooInitialDueTimes,
} from "./pending-initial-delivery.js";
import {
  cancellationHistorySelect,
  projectCancellationReason,
} from "./cancellation-reason.js";
import {
  RecoveryListIntegrityError,
  type RecoveryListItem,
  type RecoveryListResponse,
} from "./contract.js";
import {
  parseRecoveryListQuery,
  resolveRecoveryTimeZone,
  type RecoveryListQuery,
} from "./query.js";

const recoverySelect = {
  id: true,
  status: true,
  detectedAt: true,
  lastExternalActivityAt: true,
  totalPrice: true,
  currency: true,
  customer: {
    select: { shopId: true, firstName: true, lastName: true, email: true },
  },
} as const satisfies Prisma.CheckoutRecoverySelect;

const recoveryCapacitySelect = {
  ...recoverySelect,
  outreachAttempts: {
    where: { sequence: 1, status: "CAPACITY_BLOCKED", sentAt: null },
    select: { id: true },
  },
} satisfies Prisma.CheckoutRecoverySelect;

type RecoveryRow = Prisma.CheckoutRecoveryGetPayload<{
  select: typeof recoverySelect;
}>;

function project(
  row: RecoveryRow & {
    outreachAttempts?: { id: string }[];
    statusHistory?: { reason: string | null }[];
  },
  shopId: string,
  includeCancellationReason: boolean,
): RecoveryListItem {
  if (
    !/^[A-Za-z0-9_-]{1,191}$/.test(row.id) ||
    (row.customer && row.customer.shopId !== shopId)
  )
    throw new RecoveryListIntegrityError();

  const amount = row.totalPrice?.toString() ?? null;
  if (amount !== null && !/^-?\d{1,40}(?:\.\d{1,30})?$/.test(amount)) {
    throw new RecoveryListIntegrityError();
  }
  return {
    id: row.id,
    status: row.status,
    ...(includeCancellationReason ? projectCancellationReason(row) : {}),
    ...(row.status === "DETECTED" && row.outreachAttempts?.length
      ? { capacityBlocked: true }
      : {}),
    detectedAt: row.detectedAt.toISOString(),
    lastActivityAt: row.lastExternalActivityAt.toISOString(),
    totalPrice: amount,
    currency:
      row.currency && /^[A-Z]{3}$/.test(row.currency.trim())
        ? row.currency.trim()
        : null,
    customer: projectRecoveryCustomer(row.customer),
  };
}

function listWhere(
  shopId: string,
  query: RecoveryListQuery,
): Prisma.CheckoutRecoveryWhereInput {
  const deliveryWhere = {
    confirmed: merchantRecoveryWithDeliveredOutreach,
    failed: merchantRecoveryWithFailedDelivery,
  };
  const where: Prisma.CheckoutRecoveryWhereInput = {
    ...(query.delivery === "pending" || query.delivery === "history"
      ? {}
      : query.delivery
        ? deliveryWhere[query.delivery](shopId)
        : merchantRecoveryWithSentMessage(shopId)),
    shopId,
    detectedAt: { gte: query.start, lt: query.end },
  };
  if (query.status === "ongoing") {
    where.status = { in: ["DETECTED", "MESSAGE_SENT", "ENGAGED"] };
  } else if (query.status !== "all") {
    where.status = query.status;
  }
  const conditions: Prisma.CheckoutRecoveryWhereInput[] = [];
  if (query.delivery === "history") {
    conditions.push(merchantCheckoutHistory);
  }
  if (query.delivery === "failed" || query.delivery === "pending") {
    conditions.push({ NOT: merchantRecoveryWithDeliveredOutreach(shopId) });
  }
  if (query.q) {
    // Every customer predicate includes the same authenticated Shop, even for a broken legacy FK.
    const terms: Prisma.CheckoutRecoveryWhereInput[] = query.q
      .split(/\s+/u)
      .map((word) => ({
        customer: {
          is: {
            shopId,
            OR: [
              { firstName: { contains: word, mode: "insensitive" as const } },
              { lastName: { contains: word, mode: "insensitive" as const } },
              { email: { contains: word, mode: "insensitive" as const } },
            ],
          },
        },
      }));
    conditions.push(...terms);
  }
  if (conditions.length) where.AND = conditions;
  return where;
}

/** One repeatable-read snapshot for the tenant check, exact count and requested page. */
export class MerchantRecoveryListService {
  constructor(
    private readonly database: Pick<PrismaClient, "$transaction">,
    private readonly now: () => Date = () => new Date(),
    private readonly readWooInitialDueTimes?: ReadWooInitialDueTimes,
  ) {}

  async manualApprovals(
    shopId: string,
    page: number,
    includeCustomer = false,
    includePhone = false,
    groupCycles = false,
  ) {
    return this.database.$transaction((tx) =>
      readManualApprovals(tx, shopId, page, includeCustomer, includePhone, groupCycles),
    );
  }

  async updateManualApprovalMode(shopId: string, enabled: boolean) {
    return this.database.$transaction((tx) =>
      setManualApprovalMode(tx, shopId, enabled),
    );
  }

  async approveRecovery(shopId: string, recoveryIds: readonly string[]) {
    return this.database.$transaction((tx) =>
      approveManualRecovery(tx, shopId, recoveryIds),
    );
  }

  async read(
    principal: WooInstallationPrincipal,
    params: URLSearchParams,
    includeCapacity = false,
    includeCancellationReason = false,
    includeInitialDeliveries = false,
    groupCycles = false,
  ): Promise<RecoveryListResponse> {
    return this.database.$transaction(
      async (tx: Prisma.TransactionClient) => {
        const [shop, installation] = await Promise.all([
          tx.shop.findUnique({
            where: { id: principal.shopId },
            select: {
              id: true,
              domain: true,
              platform: true,
              shopifyShopId: true,
              status: true,
              defaultTimeZone: true,
            },
          }),
          tx.wooCommerceInstallation.findUnique({
            where: { id: principal.installationId },
            select: {
              id: true,
              shopId: true,
              canonicalSiteUrl: true,
              status: true,
              revokedAt: true,
              credentialVersion: true,
            },
          }),
        ]);
        if (
          !shop ||
          shop.id !== principal.shopId ||
          shop.domain !== principal.canonicalSiteUrl ||
          shop.platform !== "WOOCOMMERCE" ||
          shop.shopifyShopId !== null ||
          shop.status !== "ACTIVE" ||
          !installation ||
          installation.id !== principal.installationId ||
          installation.shopId !== principal.shopId ||
          installation.canonicalSiteUrl !== principal.canonicalSiteUrl ||
          installation.status !== "ACTIVE" ||
          installation.revokedAt !== null ||
          installation.credentialVersion !== principal.credentialVersion
        ) {
          throw new RecoveryListIntegrityError();
        }

        const now = this.now();
        const query = parseRecoveryListQuery(
          params,
          resolveRecoveryTimeZone(shop.defaultTimeZone),
          now,
        );
        const where = listWhere(principal.shopId, query);
        const pending =
          query.delivery === "pending" || query.delivery === "failed"
            ? await readPendingDeliveryRetries(tx, principal.shopId, query, now)
            : undefined;
        if (
          query.delivery === "pending" &&
          pending &&
          includeInitialDeliveries &&
          this.readWooInitialDueTimes
        ) {
          const initial = await readPendingInitialDeliveries(
            tx,
            principal.shopId,
            query,
            now,
            this.readWooInitialDueTimes,
          );
          for (const [id, row] of initial) {
            if (!pending.has(id)) pending.set(id, row);
          }
        }
        const pendingIds = pending ? [...pending.keys()] : [];
        if (query.delivery === "pending") where.id = { in: pendingIds };
        if (query.delivery === "failed" && pendingIds.length > 0)
          where.id = { notIn: pendingIds };
        const grouped = groupCycles
          ? await readLatestCheckoutCyclePage(tx, principal.shopId, query, pendingIds)
          : null;
        const cycles = new Map(grouped?.rows.map(({ id, cycle }) => [id, cycle]));
        const total = grouped?.total ?? await tx.checkoutRecovery.count({ where });
        if (!Number.isSafeInteger(total) || total < 0)
          throw new RecoveryListIntegrityError();
        const totalPages = Math.max(1, Math.ceil(total / query.pageSize));
        const page = grouped?.page ?? Math.min(query.page, totalPages);
        const records =
          total === 0
            ? []
            : await tx.checkoutRecovery.findMany({
                where: grouped
                  ? { shopId: principal.shopId, id: { in: [...cycles.keys()] } }
                  : where,
                orderBy: [{ detectedAt: "desc" }, { id: "desc" }],
                skip: grouped ? 0 : (page - 1) * query.pageSize,
                take: query.pageSize,
                select: {
                  ...(includeCapacity
                    ? recoveryCapacitySelect
                    : recoverySelect),
                  ...(includeCancellationReason
                    ? { statusHistory: cancellationHistorySelect }
                    : {}),
                },
              });
        if (grouped && records.length !== grouped.rows.length)
          throw new RecoveryListIntegrityError();
        return {
          schemaVersion: 1,
          timeZone: query.timeZone,
          from: query.from,
          to: query.to,
          q: query.q,
          status: query.status,
          ...(query.delivery ? { delivery: query.delivery } : {}),
          page,
          pageSize: query.pageSize,
          total,
          totalPages,
          hasPrevious: page > 1,
          hasNext: page < totalPages,
          items: records.map((record) => {
            const cycle = cycles.get(record.id);
            const item = {
              ...project(
              record,
              principal.shopId,
              includeCancellationReason,
              ),
              ...(cycle === undefined ? {} : { cycle }),
            };
            if (query.delivery !== "pending") return item;
            const pendingRetry = pending?.get(record.id);
            if (!pendingRetry) throw new RecoveryListIntegrityError();
            return { ...item, pendingRetry };
          }),
        } satisfies RecoveryListResponse;
      },
      { isolationLevel: "RepeatableRead" },
    );
  }
}
