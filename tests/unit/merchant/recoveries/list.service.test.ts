import assert from "node:assert/strict";
import test from "node:test";
import type { WooInstallationPrincipal } from "../../../../src/auth/woo-installation/principal.js";
import { MerchantRecoveryListService } from "../../../../src/merchant/recoveries/list.service.js";
import { RecoveryListIntegrityError } from "../../../../src/merchant/recoveries/contract.js";
import { isRecoveryListResponse } from "../../../../src/merchant/recoveries/schema.js";
import { wooInitialDeliveryJobId } from "../../../../src/merchant/recoveries/pending-initial-delivery.js";
import { merchantCheckoutHistory } from "../../../../src/merchant/recoveries/merchant-visibility.js";

const principal: WooInstallationPrincipal = {
  installationId: "woo-install",
  shopId: "woo-shop",
  canonicalSiteUrl: "https://woo.example",
  credentialVersion: 4,
};
const detectedAt = new Date("2026-10-10T16:00:00.000Z");
const baseShop = {
  id: "woo-shop",
  domain: "https://woo.example",
  platform: "WOOCOMMERCE",
  shopifyShopId: null,
  status: "ACTIVE",
  defaultTimeZone: "Europe/London",
};
const baseInstallation = {
  id: "woo-install",
  shopId: "woo-shop",
  canonicalSiteUrl: "https://woo.example",
  status: "ACTIVE",
  revokedAt: null,
  credentialVersion: 4,
};
const recovery = {
  id: "recovery_123",
  status: "COMPLETED",
  detectedAt,
  lastExternalActivityAt: new Date("2026-10-10T16:45:00.000Z"),
  totalPrice: { toString: () => "102.123456" },
  currency: "GBP",
  checkoutUrl: "https://woo.example?token=must-not-escape",
  checkoutToken: "private-checkout-token",
  customer: { shopId: "woo-shop" },
  checkoutContactSnapshot: {
    firstName: "Ada",
    lastName: "Lovelace",
    email: "ada@example.invalid",
    phone: "+4412345678",
  },
};

function makeService(
  options: {
    shop?: unknown;
    installation?: unknown;
    total?: number;
    rows?: unknown[];
    groupedRows?: { id: string; cycle: number }[];
    pendingRows?: { id: string; nextAttemptAt: Date; attemptsMade: number }[];
    initialRows?: {
      recoveryId: string;
      attemptId: string;
      holdUntil: Date;
      manualApprovalGrantedAt?: Date | null;
    }[];
    readInitialDueTimes?: (
      jobIds: readonly string[],
    ) => Promise<(number | null)[]>;
  } = {},
) {
  const calls: Array<{ operation: string; input: unknown }> = [];
  const shop = options.shop === undefined ? baseShop : options.shop;
  const installation =
    options.installation === undefined
      ? baseInstallation
      : options.installation;
  const db = {
    $transaction: async (
      callback: (tx: unknown) => Promise<unknown>,
      input: unknown,
    ) => {
      calls.push({ operation: "transaction", input });
      return callback({
        $queryRaw: async (query: { text: string } | TemplateStringsArray) => {
          if (Array.isArray(query)) {
            const statement = (query as TemplateStringsArray).join("");
            if (statement.includes("count(*) AS total"))
              return [{ total: BigInt(options.groupedRows?.length ?? 0) }];
            return options.groupedRows ?? [];
          }
          return (query as { text: string }).text.includes('AS "holdUntil"')
            ? (options.initialRows ?? [])
            : (options.pendingRows ?? []);
        },
        shop: {
          findUnique: async (args: unknown) => {
            calls.push({ operation: "shop", input: args });
            return shop;
          },
        },
        wooCommerceInstallation: {
          findUnique: async (args: unknown) => {
            calls.push({ operation: "installation", input: args });
            return installation;
          },
        },
        checkoutRecovery: {
          count: async (args: unknown) => {
            calls.push({ operation: "count", input: args });
            return options.total ?? 1;
          },
          findMany: async (args: unknown) => {
            calls.push({ operation: "page", input: args });
            return options.rows ?? [recovery];
          },
        },
      });
    },
  };
  return {
    service: new MerchantRecoveryListService(
      db as never,
      () => new Date("2026-10-11T19:30:00.000Z"),
      options.readInitialDueTimes,
    ),
    calls,
  };
}

function selection(
  calls: Array<{ operation: string; input: unknown }>,
  name: string,
): Record<string, unknown> {
  const entry = calls.find(({ operation }) => operation === name);
  assert.ok(entry, `Expected ${name} query`);
  return entry.input as Record<string, unknown>;
}

test("authenticates Woo shop within the snapshot; count and page are scoped and ordered", async () => {
  const { service, calls } = makeService({ total: 12 });
  const response = await service.read(
    principal,
    new URLSearchParams("page=2&pageSize=10"),
  );
  assert.equal(response.page, 2);
  assert.equal(response.pageSize, 10);
  assert.equal(response.total, 12);
  assert.equal(response.totalPages, 2);
  assert.equal(response.hasPrevious, true);
  assert.equal(response.hasNext, false);
  assert.equal(response.timeZone, "Europe/London");
  assert.deepEqual(selection(calls, "transaction"), {
    isolationLevel: "RepeatableRead",
  });
  assert.deepEqual(
    selection(calls, "count").where,
    selection(calls, "page").where,
  );
  const where = selection(calls, "count").where as Record<string, unknown>;
  assert.equal(where.shopId, principal.shopId);
  assert.deepEqual(where.NOT, { status: "DETECTED" });
  assert.deepEqual(where.OR, [
    { messageSentAt: { not: null } },
    {
      conversation: {
        is: {
          OR: [{ shopId: principal.shopId }, { shopId: null }],
          messages: {
            some: {
              direction: "OUTBOUND",
              status: { in: ["SENT", "DELIVERED", "READ"] },
              providerMessageId: { not: null },
              sentAt: { not: null },
              failedAt: null,
            },
          },
        },
      },
    },
  ]);
  assert.deepEqual(where.detectedAt, {
    gte: new Date("2026-09-11T23:00:00.000Z"),
    lt: new Date("2026-10-11T23:00:00.000Z"),
  });
  assert.deepEqual(selection(calls, "page").orderBy, [
    { detectedAt: "desc" },
    { id: "desc" },
  ]);
  assert.equal(selection(calls, "page").skip, 10);
  assert.equal(selection(calls, "page").take, 10);
  assert.deepEqual(response.items, [
    {
      id: "recovery_123",
      status: "COMPLETED",
      detectedAt: detectedAt.toISOString(),
      lastActivityAt: "2026-10-10T16:45:00.000Z",
      totalPrice: "102.123456",
      currency: "GBP",
      customer: { displayName: "Ada Lovelace", email: "ada@example.invalid" },
    },
  ]);
  assert.equal(isRecoveryListResponse(response), true);
  assert.doesNotMatch(
    JSON.stringify(response),
    /private-checkout-token|must-not-escape|\+4412345678|woo-shop/,
  );
  assert.equal(
    calls.filter(({ operation }) => ["count", "page"].includes(operation))
      .length,
    2,
  );
});

test("ongoing and full-name search retain tenant scopes for both count and page", async () => {
  const { service, calls } = makeService({ total: 1 });
  const response = await service.read(
    principal,
    new URLSearchParams("status=ongoing&q=Ada%20Lovelace"),
  );
  assert.equal(response.total, 1);
  assert.equal(response.totalPages, 1);
  assert.equal(response.page, 1);
  assert.equal(response.hasPrevious, false);
  assert.equal(response.hasNext, false);
  const where = selection(calls, "count").where as Record<string, unknown>;
  assert.deepEqual(where.status, {
    in: ["DETECTED", "MESSAGE_SENT", "ENGAGED"],
  });
  assert.deepEqual(where.AND, [
    { customer: { is: { shopId: principal.shopId } } },
    ...["Ada", "Lovelace"].map((word) => ({
      OR: ["firstName", "lastName", "email"].map((field) => ({
        checkoutContactSnapshot: {
          path: [field],
          string_contains: word,
          mode: "insensitive",
        },
      })),
    })),
  ]);
  assert.deepEqual(selection(calls, "page").where, where);
});

test("zero-count response omits the page query", async () => {
  const { service, calls } = makeService({ total: 0, rows: [] });
  const response = await service.read(principal, new URLSearchParams());
  assert.equal(response.total, 0);
  assert.equal(
    calls.some(({ operation }) => operation === "page"),
    false,
  );
});

test("checkout history applies the pre-send cancellation predicate within the requested shop and filters", async () => {
  const { service, calls } = makeService({
    rows: [
      {
        ...recovery,
        status: "CANCELLED",
        statusHistory: [{ reason: "CHECKOUT_RESUMED" }],
      },
    ],
  });
  const response = await service.read(
    principal,
    new URLSearchParams("delivery=history&status=CANCELLED"),
    false,
    true,
  );
  const where = selection(calls, "count").where as Record<string, unknown>;
  assert.equal(where.shopId, principal.shopId);
  assert.equal(where.status, "CANCELLED");
  assert.deepEqual(where.AND, [merchantCheckoutHistory]);
  assert.deepEqual(selection(calls, "page").where, where);
  assert.equal(isRecoveryListResponse(response), true);
  assert.equal(response.delivery, "history");
  assert.equal(response.items[0]?.cancellationReason, "CHECKOUT_RESUMED");
});

test("the grouped list hydrates only the selected latest cycle and exposes no checkout key", async () => {
  const { service, calls } = makeService({
    groupedRows: [{ id: recovery.id, cycle: 2 }],
    rows: [recovery],
  });
  const result = await service.read(
    principal,
    new URLSearchParams("delivery=confirmed"),
    false, false, false, true,
  );
  assert.equal(result.total, 1);
  assert.equal(result.items[0]?.cycle, 2);
  assert.equal(isRecoveryListResponse(result), true);
  assert.doesNotMatch(JSON.stringify(result), /private-checkout-token/);
  assert.deepEqual(selection(calls, "page").where, {
    shopId: principal.shopId, id: { in: [recovery.id] },
  });
});

test("Delivery failed requires a failed provider message and excludes confirmed outreach", async () => {
  const confirmed = makeService();
  const failed = makeService();
  const confirmedPage = await confirmed.service.read(
    principal,
    new URLSearchParams("delivery=confirmed&q=Ada"),
  );
  const failedPage = await failed.service.read(
    principal,
    new URLSearchParams("delivery=failed&q=Ada"),
  );
  const confirmedWhere = selection(confirmed.calls, "count").where as {
    OR: unknown;
    AND: unknown[];
  };
  const failedWhere = selection(failed.calls, "count").where as {
    OR: Array<{
      conversation: { is: { messages: { some: Record<string, unknown> } } };
    }>;
    AND: unknown[];
  };
  assert.equal(confirmedPage.delivery, "confirmed");
  assert.equal(failedPage.delivery, "failed");
  assert.ok(
    isRecoveryListResponse(confirmedPage) && isRecoveryListResponse(failedPage),
  );
  assert.equal(failedWhere.OR.length, 2);
  for (const { conversation } of failedWhere.OR) {
    const message = conversation.is.messages.some;
    assert.equal(message.direction, "OUTBOUND");
    assert.equal(message.status, "FAILED");
    assert.deepEqual(message.providerMessageId, { not: null });
    assert.deepEqual(message.failedAt, { not: null });
    assert.equal(message.deliveredAt, null);
    assert.equal(message.readAt, null);
  }
  assert.deepEqual(failedWhere.AND, [
    { NOT: { OR: confirmedWhere.OR } },
    ...confirmedWhere.AND,
  ]);
  assert.deepEqual(selection(failed.calls, "page").where, failedWhere);
  assert.deepEqual(selection(confirmed.calls, "page").where, confirmedWhere);
});

test("a recorded marketing hold appears only in Pending and includes the retry time and count", async () => {
  const nextAttemptAt = new Date("2026-10-12T19:30:00.000Z");
  const pendingRows = [{ id: recovery.id, attemptsMade: 2, nextAttemptAt }];
  const pending = makeService({ pendingRows });
  const failed = makeService({ pendingRows, total: 0 });
  const page = await pending.service.read(
    principal,
    new URLSearchParams("delivery=pending"),
  );
  const failurePage = await failed.service.read(
    principal,
    new URLSearchParams("delivery=failed"),
  );
  assert.deepEqual(
    (selection(pending.calls, "count").where as { id: unknown }).id,
    {
      in: [recovery.id],
    },
  );
  assert.deepEqual(
    (selection(failed.calls, "count").where as { id: unknown }).id,
    {
      notIn: [recovery.id],
    },
  );
  assert.equal(isRecoveryListResponse(page), true);
  assert.deepEqual(page.items[0]?.pendingRetry, {
    attemptsMade: 2,
    nextAttemptAt: nextAttemptAt.toISOString(),
  });
  assert.deepEqual(failurePage.items, []);
});

test("only an opted-in pending list returns a first send delayed by recipient cooldown", async () => {
  const holdUntil = new Date("2026-10-11T21:00:00.000Z");
  const initialRows = [
    { recoveryId: recovery.id, attemptId: "initial_123", holdUntil },
  ];
  const rows = [{ ...recovery, status: "DETECTED" }];
  let reads = 0;
  const makePendingService = (total: number) =>
    makeService({
      initialRows,
      rows,
      total,
      async readInitialDueTimes(ids) {
        reads++;
        assert.deepEqual(ids, [
          wooInitialDeliveryJobId(recovery.id, "initial_123"),
        ]);
        return [holdUntil.getTime()];
      },
    });
  const query = new URLSearchParams("delivery=pending");
  const legacyPage = await makePendingService(0).service.read(principal, query);
  assert.deepEqual(legacyPage.items, []);
  assert.equal(reads, 0);
  const pending = makePendingService(1);
  const page = await pending.service.read(principal, query, false, false, true);
  assert.equal(reads, 1);
  assert.deepEqual(
    (selection(pending.calls, "count").where as { id: unknown }).id,
    { in: [recovery.id] },
  );
  assert.equal(isRecoveryListResponse(page), true);
  assert.deepEqual(page.items[0]?.pendingRetry, {
    attemptsMade: 0,
    nextAttemptAt: holdUntil.toISOString(),
    reason: "RECIPIENT_COOLDOWN",
  });
});

for (const match of ["approval-specific", "legacy"] as const) {
  test(`reads a manually approved Woo delivery from the ${match} delayed job`, async () => {
    const manualApprovalGrantedAt = new Date("2026-10-11T19:25:00.000Z");
    const holdUntil = new Date("2026-10-11T21:00:00.000Z");
    const legacyId = wooInitialDeliveryJobId(recovery.id, "initial_123");
    const dueAt = holdUntil.getTime() - 60_000;
    const { service } = makeService({
      initialRows: [
        {
          recoveryId: recovery.id,
          attemptId: "initial_123",
          holdUntil,
          manualApprovalGrantedAt,
        },
      ],
      rows: [{ ...recovery, status: "DETECTED" }],
      total: 1,
      async readInitialDueTimes(ids) {
        assert.deepEqual(ids, [
          `${legacyId}-${manualApprovalGrantedAt.getTime()}`,
          legacyId,
        ]);
        return match === "approval-specific"
          ? [dueAt, holdUntil.getTime()]
          : [null, dueAt];
      },
    });

    const page = await service.read(
      principal,
      new URLSearchParams("delivery=pending"),
      false,
      false,
      true,
    );
    assert.deepEqual(page.items[0]?.pendingRetry, {
      attemptsMade: 0,
      nextAttemptAt: new Date(dueAt).toISOString(),
      reason: "RECIPIENT_COOLDOWN",
    });
  });
}

test("first page advertises Next and does not request data beyond page size", async () => {
  const { service, calls } = makeService({ total: 51 });
  const result = await service.read(
    principal,
    new URLSearchParams("page=1&pageSize=25"),
  );
  assert.deepEqual(
    [result.page, result.totalPages, result.hasPrevious, result.hasNext],
    [1, 3, false, true],
  );
  assert.equal(selection(calls, "page").skip, 0);
  assert.equal(selection(calls, "page").take, 25);
});

test("clamps requested page to real last page and uses consistent skip/take", async () => {
  const { service, calls } = makeService({ total: 52, rows: [] });
  const response = await service.read(
    principal,
    new URLSearchParams("page=9999&pageSize=25&status=COMPLETED"),
  );
  assert.deepEqual(
    [
      response.page,
      response.totalPages,
      response.hasPrevious,
      response.hasNext,
    ],
    [3, 3, true, false],
  );
  assert.deepEqual(
    selection(calls, "count").where &&
      (selection(calls, "count").where as Record<string, unknown>).status,
    "COMPLETED",
  );
  assert.equal(selection(calls, "page").skip, 50);
  assert.equal(selection(calls, "page").take, 25);
});

test("empty shop response is an honest zero with default first page", async () => {
  const { service } = makeService({ total: 0, rows: [] });
  const response = await service.read(principal, new URLSearchParams());
  assert.deepEqual(
    [response.items, response.total, response.page, response.totalPages],
    [[], 0, 1, 1],
  );
});

test("null customer, null amount and invalid currency are safely projected", async () => {
  const { service } = makeService({
    rows: [
      { ...recovery, customer: null, totalPrice: null, currency: "<private>" },
    ],
  });
  const response = await service.read(principal, new URLSearchParams());
  assert.deepEqual(response.items[0]?.customer, null);
  assert.deepEqual(
    [response.items[0]?.totalPrice, response.items[0]?.currency],
    [null, null],
  );
  assert.equal(isRecoveryListResponse(response), true);
});

test("Shop mismatch, Shopify platform, revoked installation and changed credential cannot read rows", async () => {
  for (const option of [
    { shop: null },
    { shop: { ...baseShop, platform: "SHOPIFY" } },
    { shop: { ...baseShop, domain: "https://foreign.example" } },
    { shop: { ...baseShop, shopifyShopId: "gid://Shopify/Shop/123" } },
    { shop: { ...baseShop, status: "SUSPENDED" } },
    { installation: null },
    { installation: { ...baseInstallation, status: "REVOKED" } },
    { installation: { ...baseInstallation, credentialVersion: 5 } },
    { installation: { ...baseInstallation, shopId: "foreign" } },
  ]) {
    const { service, calls } = makeService(option);
    await assert.rejects(
      () => service.read(principal, new URLSearchParams()),
      RecoveryListIntegrityError,
    );
    assert.equal(
      calls.some(
        ({ operation }) => operation === "count" || operation === "page",
      ),
      false,
    );
  }
});

test("a corrupt foreign-Shop customer relationship fails closed without exposing their identity", async () => {
  const { service } = makeService({
    rows: [
      { ...recovery, customer: { ...recovery.customer, shopId: "foreign" } },
    ],
  });
  await assert.rejects(
    () => service.read(principal, new URLSearchParams()),
    RecoveryListIntegrityError,
  );
});

test("the output schema rejects unknown fields, unbounded arrays and wrong pagination flags", async () => {
  const { service } = makeService();
  const result = await service.read(principal, new URLSearchParams());
  assert.equal(isRecoveryListResponse({ ...result, shopId: "foreign" }), false);
  assert.equal(isRecoveryListResponse({ ...result, hasNext: true }), false);
  assert.equal(
    isRecoveryListResponse({
      ...result,
      items: [{ ...result.items[0], checkoutUrl: "https://secret.example" }],
    }),
    false,
  );
  assert.equal(
    isRecoveryListResponse({
      ...result,
      items: Array(51).fill(result.items[0]),
    }),
    false,
  );
});

test("exposes a credit block only for detected recoveries with a blocked initial attempt", async () => {
  const blocked = {
    ...recovery,
    status: "DETECTED",
    outreachAttempts: [{ id: "attempt_1" }],
  };
  const { service, calls } = makeService({
    total: 3,
    rows: [
      blocked,
      { ...blocked, id: "recovery_pending", outreachAttempts: [] },
      { ...blocked, id: "recovery_sent", status: "MESSAGE_SENT" },
    ],
  });
  const result = await service.read(principal, new URLSearchParams(), true);
  assert.equal(isRecoveryListResponse(result), true);
  assert.deepEqual(
    result.items.map((item) => item.capacityBlocked),
    [true, undefined, undefined],
  );
  assert.deepEqual(
    (selection(calls, "page").select as Record<string, unknown>)
      .outreachAttempts,
    {
      where: { sequence: 1, status: "CAPACITY_BLOCKED", sentAt: null },
      select: { id: true },
    },
  );
});

test("projects an opted-in cancelled recovery’s latest safe reason", async () => {
  const cancelled = { ...recovery, status: "CANCELLED" };
  const { service, calls } = makeService({
    total: 4,
    rows: [
      { ...cancelled, statusHistory: [{ reason: "CHECKOUT_RESUMED" }] },
      {
        ...cancelled,
        id: "recovery_cancelled",
        statusHistory: [{ reason: "woo-order-cancelled" }],
      },
      {
        ...cancelled,
        id: "recovery_unknown",
        statusHistory: [{ reason: "unmapped diagnostic text" }],
      },
      {
        ...recovery,
        id: "recovery_live",
        statusHistory: [{ reason: "CHECKOUT_RESUMED" }],
      },
    ],
  });
  const result = await service.read(
    principal,
    new URLSearchParams(),
    false,
    true,
  );
  assert.equal(isRecoveryListResponse(result), true);
  assert.deepEqual(
    result.items.map((item) => item.cancellationReason),
    ["CHECKOUT_RESUMED", "ORDER_CANCELLED", undefined, undefined],
  );
  assert.deepEqual(
    (selection(calls, "page").select as Record<string, unknown>).statusHistory,
    {
      where: { toStatus: "CANCELLED" },
      orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
      take: 1,
      select: { reason: true },
    },
  );
  const oldClient = await service.read(principal, new URLSearchParams());
  assert.equal(
    oldClient.items.some((item) => Object.hasOwn(item, "cancellationReason")),
    false,
  );
});
