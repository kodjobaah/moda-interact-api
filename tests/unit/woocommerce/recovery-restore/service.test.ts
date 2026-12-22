import assert from "node:assert/strict";
import test from "node:test";
import { WooRestoreResolveResponseV1Schema } from "@modainteract/moda-interact-shared/woocommerce";
import { WooRecoveryRestoreService } from "../../../../src/woocommerce/recovery-restore/service.js";

const now = new Date("2026-10-30T12:00:00.000Z");
const principal = {
  installationId: "install_123",
  shopId: "shop_123",
  canonicalSiteUrl: "https://merchant.example/store",
  credentialVersion: 4,
};
const token = Buffer.alloc(32, 8).toString("base64url");
const recoveryId = "recovery_123";
const restoreUrl = `${principal.canonicalSiteUrl}/?moda_interact_resume=1&r=${recoveryId}&t=${token}`;
const snapshot = {
  schemaVersion: "woo.cart-restore.v1",
  kind: "supported",
  appliedCouponCodes: ["EXPIRED10"],
  lines: [{ productId: "101", quantity: 2 }],
};

function makeRow(overrides: Record<string, unknown> = {}) {
  return {
    checkoutRecoveryLifetimeDays: 21,
    id: recoveryId,
    shopId: principal.shopId,
    checkoutToken: "checkout_key_123",
    generation: 2,
    status: "MESSAGE_SENT",
    initialMessageSent: true,
    completedAt: null,
    expiredAt: null,
    lastExternalActivityAt: new Date(now.getTime() - 60_000),
    checkoutUrl: restoreUrl,
    wooRestoreSnapshot: snapshot,
    conversationId: "conversation_123",
    shopDomain: principal.canonicalSiteUrl,
    shopStatus: "ACTIVE",
    shopPlatform: "WOOCOMMERCE",
    shopifyShopId: null,
    installationCanonicalSiteUrl: principal.canonicalSiteUrl,
    installationStatus: "ACTIVE",
    installationCredentialVersion: principal.credentialVersion,
    installationRevokedAt: null,
    ...overrides,
  };
}

function harness(rows: unknown[] | (() => unknown[])) {
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  const offerReader = {
    async read() {
      return { kind: "NONE" as const, reason: "NO_CONFIRMED_OFFER" as const };
    },
  };
  const service = new WooRecoveryRestoreService(
    {
      async $queryRaw(query: { sql: string; values: unknown[] }) {
        queries.push(query);
        return typeof rows === "function" ? rows() : rows;
      },
    } as never,
    offerReader,
    () => now,
  );
  return { service, queries };
}

test("resolves only the tenant's latest supported eligible recovery and returns the complete Shared v1 response", async () => {
  const { service, queries } = harness([makeRow()]);
  const result = await service.resolve(principal, {
    schemaVersion: "woo.restore.resolve.v1",
    recoveryId,
    token,
  });

  assert.ok(result);
  const { initialMessageSent, ...restore } = result;
  assert.equal(initialMessageSent, true);
  assert.deepEqual(WooRestoreResolveResponseV1Schema.parse(restore), {
    schemaVersion: "woo.restore.resolve.v1",
    status: "eligible",
    recoveryId,
    checkoutKey: "checkout_key_123",
    snapshot,
    outreachOffer: { kind: "NONE", reason: "NO_CONFIRMED_OFFER" },
  });
  assert.match(
    queries[0]!.sql,
    /LEFT JOIN "public"\."BackgroundRuntimeConfig"/,
  );
  assert.match(queries[0]!.sql, /config\."id" = 'default'/);
  assert.match(queries[0]!.sql, /cr\."shopId" =/);
  assert.match(queries[0]!.sql, /MAX\(latest\."generation"\)/);
  assert.match(queries[0]!.sql, /cr\."messageSentAt" IS NOT NULL/);
  assert.match(queries[0]!.sql, /"whatsapp"\."Conversation"/);
  assert.ok(queries[0]!.values.includes(principal.shopId));
  assert.ok(queries[0]!.values.includes(principal.installationId));
  assert.equal("$executeRaw" in service, false);
});

test("an unsent recovery can restore without representing an earlier WhatsApp opt-in", async () => {
  const { service } = harness([
    makeRow({ status: "DETECTED", initialMessageSent: false }),
  ]);
  const result = await service.resolve(principal, {
    schemaVersion: "woo.restore.resolve.v1",
    recoveryId,
    token,
  });
  assert.equal(result?.initialMessageSent, false);
});

test("the resumed link returns its basket repeatedly without changing the original recovery status", async () => {
  const row = makeRow({
    status: "CANCELLED",
    cancelledByCheckoutResumption: true,
  });
  const { service, queries } = harness([row]);
  const request = {
    schemaVersion: "woo.restore.resolve.v1" as const,
    recoveryId,
    token,
  };
  assert.equal(await service.resolve(principal, request), null);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await service.resolve(principal, request, true);
    assert.deepEqual(result?.snapshot, snapshot);
    assert.equal(result?.checkoutAlreadyResumed, true);
    assert.equal(result?.initialMessageSent, true);
  }
  assert.equal(row.status, "CANCELLED");
  assert.equal(queries.length, 5);
  assert.ok(
    queries.every(({ sql }) => /MAX\(latest\."generation"\)/.test(sql)),
  );
});

test("resumed restore still rejects other cancellations, completed and expired checkouts, and invalid links", async () => {
  const request = {
    schemaVersion: "woo.restore.resolve.v1" as const,
    recoveryId,
    token,
  };
  for (const overrides of [
    { cancelledByCheckoutResumption: false },
    { completedAt: now },
    { expiredAt: now },
    { lastExternalActivityAt: new Date(now.getTime() - 21 * 86_400_000) },
    {
      checkoutUrl: restoreUrl.replace(
        token,
        Buffer.alloc(32, 9).toString("base64url"),
      ),
    },
    { shopId: "another_shop" },
  ]) {
    const { service } = harness([
      makeRow({
        status: "CANCELLED",
        cancelledByCheckoutResumption: true,
        ...overrides,
      }),
    ]);
    assert.equal(await service.resolve(principal, request, true), null);
  }
});

test("billing prefill uses the original outreach recipient for an active or already-resumed checkout", async () => {
  const request = { recoveryId, token, checkoutKey: "checkout_key_123" };
  const phone = "+447700900123";
  const active = makeRow({
    initialRecipient: phone,
    latestGeneration: true,
  });
  const { service, queries } = harness([active]);
  assert.equal(await service.resolveBillingPhone(principal, request), phone);
  assert.match(queries[0]!.sql, /"RecoveryOutreachAttempt"/);
  assert.match(queries[0]!.sql, /attempt\."sequence" = 1/);
  assert.match(queries[0]!.sql, /attempt\."trigger" = 'INITIAL'/);
  assert.ok(queries[0]!.values.includes(request.checkoutKey));

  const resumed = harness([
    {
      ...active,
      status: "CANCELLED",
      cancelledByCheckoutResumption: true,
      latestGeneration: false,
      initialRecipient: phone.slice(1),
    },
  ]);
  assert.equal(
    await resumed.service.resolveBillingPhone(principal, request),
    phone,
  );
  assert.equal(
    await resumed.service.resolve(principal, {
      schemaVersion: "woo.restore.resolve.v1",
      recoveryId,
      token,
    }),
    null,
  );
});

test("billing prefill denies wrong links, carts, shops, and ineligible recovery records", async () => {
  const request = { recoveryId, token, checkoutKey: "checkout_key_123" };
  const active = makeRow({
    initialRecipient: "+447700900123",
    latestGeneration: true,
  });
  for (const overrides of [
    { checkoutToken: "another_cart" },
    { shopId: "another_shop" },
    { installationRevokedAt: now },
    { installationCredentialVersion: 3 },
    { status: "CANCELLED", cancelledByCheckoutResumption: false },
    {
      status: "CANCELLED",
      cancelledByCheckoutResumption: true,
      completedAt: now,
    },
    { status: "EXPIRED", expiredAt: now },
    { latestGeneration: false },
    { lastExternalActivityAt: new Date(now.getTime() - 21 * 86_400_000) },
    { initialRecipient: null },
    { initialRecipient: "invalid" },
  ]) {
    const { service } = harness([{ ...active, ...overrides }]);
    assert.equal(await service.resolveBillingPhone(principal, request), null);
  }
  const { service } = harness([active]);
  assert.equal(
    await service.resolveBillingPhone(principal, {
      ...request,
      token: Buffer.alloc(32, 9).toString("base64url"),
    }),
    null,
  );
});

test("uniformly denies wrong tenant, terminal, stale, disabled and unsupported recovery state", async () => {
  const cases = [
    makeRow({ shopId: "another-shop" }),
    makeRow({ status: "COMPLETED", completedAt: now }),
    makeRow({ status: "CANCELLED" }),
    makeRow({ status: "EXPIRED", expiredAt: now }),
    makeRow({ status: "PENDING" }),
    makeRow({
      lastExternalActivityAt: new Date(
        now.getTime() - 21 * 24 * 60 * 60 * 1000,
      ),
    }),
    makeRow({ lastExternalActivityAt: new Date(now.getTime() + 1) }),
    makeRow({ shopStatus: "UNINSTALLED" }),
    makeRow({ shopPlatform: "SHOPIFY", shopifyShopId: "legacy" }),
    makeRow({ installationStatus: "REVOKED" }),
    makeRow({ installationRevokedAt: now }),
    makeRow({ installationCredentialVersion: 3 }),
    makeRow({ shopDomain: "https://other.example/store" }),
    makeRow({ installationCanonicalSiteUrl: "https://other.example/store" }),
    makeRow({
      wooRestoreSnapshot: {
        schemaVersion: "woo.cart-restore.v1",
        kind: "unsupported",
        reason: "ITEMS_UNAVAILABLE",
        appliedCouponCodes: [],
      },
    }),
    makeRow({ wooRestoreSnapshot: { ...snapshot, extra: true } }),
  ];
  for (const row of cases) {
    const { service } = harness([row]);
    assert.equal(
      await service.resolve(principal, {
        schemaVersion: "woo.restore.resolve.v1",
        recoveryId,
        token,
      }),
      null,
    );
  }
});

test("uses the canonical lifetime with exact millisecond boundaries and no business maximum", async () => {
  const dayMs = 86_400_000;
  for (const days of [1, 21, 91, 180, 365]) {
    for (const [ageMs, expected] of [
      [days * dayMs - 1, true],
      [days * dayMs, false],
      [days * dayMs + 1, false],
    ] as const) {
      const { service } = harness([
        makeRow({
          checkoutRecoveryLifetimeDays: days,
          lastExternalActivityAt: new Date(now.getTime() - ageMs),
        }),
      ]);
      const result = await service.resolve(principal, {
        schemaVersion: "woo.restore.resolve.v1",
        recoveryId,
        token,
      });
      assert.equal(Boolean(result), expected);
    }
  }

  const eightDaysOld = new Date(now.getTime() - 8 * dayMs);
  for (const lifetimeDays of [21, 91, 180, 365, 2_147_483_647]) {
    const { service } = harness([
      makeRow({
        checkoutRecoveryLifetimeDays: lifetimeDays,
        lastExternalActivityAt:
          lifetimeDays === 2_147_483_647
            ? new Date(now.getTime() - 90_000_000 * dayMs)
            : eightDaysOld,
      }),
    ]);
    assert.ok(
      await service.resolve(principal, {
        schemaVersion: "woo.restore.resolve.v1",
        recoveryId,
        token,
      }),
    );
  }

  const sixMinutesOld = harness([
    makeRow({ lastExternalActivityAt: new Date(now.getTime() - 6 * 60_000) }),
  ]);
  assert.ok(
    await sixMinutesOld.service.resolve(principal, {
      schemaVersion: "woo.restore.resolve.v1",
      recoveryId,
      token,
    }),
  );
});

test("zero lifetime always denies and invalid or missing configuration fails closed", async () => {
  for (const lastExternalActivityAt of [now, new Date(now.getTime() - 1)]) {
    const { service } = harness([
      makeRow({ checkoutRecoveryLifetimeDays: 0, lastExternalActivityAt }),
    ]);
    assert.equal(
      await service.resolve(principal, {
        schemaVersion: "woo.restore.resolve.v1",
        recoveryId,
        token,
      }),
      null,
    );
  }

  for (const checkoutRecoveryLifetimeDays of [
    null,
    -1,
    1.5,
    "21",
    2_147_483_648,
    undefined,
  ]) {
    const { service } = harness([makeRow({ checkoutRecoveryLifetimeDays })]);
    await assert.rejects(
      service.resolve(principal, {
        schemaVersion: "woo.restore.resolve.v1",
        recoveryId,
        token,
      }),
      /Invalid checkout recovery lifetime configuration/,
    );
  }

  const { service } = harness([
    makeRow({ id: null, checkoutRecoveryLifetimeDays: null }),
  ]);
  await assert.rejects(
    service.resolve(principal, {
      schemaVersion: "woo.restore.resolve.v1",
      recoveryId,
      token,
    }),
    /Invalid checkout recovery lifetime configuration/,
  );
});

test("reads changed policy on the next resolve and propagates database failures", async () => {
  const row = makeRow({
    lastExternalActivityAt: new Date(now.getTime() - 8 * 86_400_000),
  });
  const { service, queries } = harness(() => [row]);
  assert.ok(
    await service.resolve(principal, {
      schemaVersion: "woo.restore.resolve.v1",
      recoveryId,
      token,
    }),
  );
  row.checkoutRecoveryLifetimeDays = 1;
  assert.equal(
    await service.resolve(principal, {
      schemaVersion: "woo.restore.resolve.v1",
      recoveryId,
      token,
    }),
    null,
  );
  assert.equal(queries.length, 3);

  const dependencyError = new Error("database unavailable");
  const broken = new WooRecoveryRestoreService(
    {
      async $queryRaw() {
        throw dependencyError;
      },
    } as never,
    {
      async read() {
        return { kind: "NONE" as const, reason: "NO_CONFIRMED_OFFER" as const };
      },
    },
    () => now,
  );
  await assert.rejects(
    broken.resolve(principal, {
      schemaVersion: "woo.restore.resolve.v1",
      recoveryId,
      token,
    }),
    (error) => error === dependencyError,
  );
});

test("rechecks recovery eligibility and generation after reading offer evidence", async () => {
  const rows = [makeRow(), makeRow({ status: "COMPLETED", completedAt: now })];
  let offerReads = 0;
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  const service = new WooRecoveryRestoreService(
    {
      async $queryRaw(query: { sql: string; values: unknown[] }) {
        queries.push(query);
        return [rows.shift()];
      },
    } as never,
    {
      async read() {
        offerReads += 1;
        return {
          kind: "CHECKOUT_CODE",
          code: "SAVE15",
          providerDiscountId: "discount-1",
        };
      },
    },
    () => now,
  );

  assert.equal(
    await service.resolve(principal, {
      schemaVersion: "woo.restore.resolve.v1",
      recoveryId,
      token,
    }),
    null,
  );
  assert.equal(offerReads, 1);
  assert.equal(queries.length, 2);
});

test("rejects token, recovery identity, host, scheme, query and path tampering", async () => {
  const cases: Array<{ row?: Record<string, unknown>; token?: string }> = [
    { token: Buffer.alloc(32, 9).toString("base64url") },
    {
      row: {
        checkoutUrl: `${principal.canonicalSiteUrl}/?moda_interact_resume=1&r=another&t=${token}`,
      },
    },
    {
      row: {
        checkoutUrl: `https://attacker.example/store/?moda_interact_resume=1&r=${recoveryId}&t=${token}`,
      },
    },
    {
      row: {
        checkoutUrl: `http://merchant.example/store/?moda_interact_resume=1&r=${recoveryId}&t=${token}`,
      },
    },
    {
      row: {
        checkoutUrl: `${principal.canonicalSiteUrl}/wrong/?moda_interact_resume=1&r=${recoveryId}&t=${token}`,
      },
    },
    { row: { checkoutUrl: `${restoreUrl}&shopId=shop_123` } },
    {
      row: {
        checkoutUrl: `${principal.canonicalSiteUrl}/?moda_interact_resume=1&r=${recoveryId}&r=${recoveryId}&t=${token}`,
      },
    },
    { row: { checkoutUrl: `${restoreUrl}#fragment` } },
  ];
  for (const current of cases) {
    const { service } = harness([makeRow(current.row)]);
    assert.equal(
      await service.resolve(principal, {
        schemaVersion: "woo.restore.resolve.v1",
        recoveryId,
        token: current.token ?? token,
      }),
      null,
    );
  }
});
