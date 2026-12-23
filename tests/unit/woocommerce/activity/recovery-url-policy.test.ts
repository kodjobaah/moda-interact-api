import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { test } from "node:test";
import {
  createWooRecoveryUrlPolicy,
  wooRecoveryUrlBlocked,
  WOO_RECOVERY_URL_BLOCKED,
} from "../../../../src/woocommerce/activity/recovery-url-policy.js";
import { createWooCheckoutActivityRoute } from "../../../../src/woocommerce/activity/routes.js";
import { event } from "../../../fixtures/woocommerce/activity/checkout-event.js";
import { orderPaid } from "../../../fixtures/woocommerce/activity/order-event.js";

const canonicalSiteUrl = "https://local-shop.trycloudflare.com";
const principal = {
  shopId: "local-shop",
  installationId: "local-installation",
  canonicalSiteUrl,
  credentialVersion: 1,
};
const policy = {
  enabled: true,
  blockedHostSuffixes: "trycloudflare.com, ngrok-free.app",
  allowedHosts: "allowed.trycloudflare.com",
};

test("the checkout URL policy matches DNS labels and exact exceptions", () => {
  assert.equal(wooRecoveryUrlBlocked(policy, canonicalSiteUrl), true);
  assert.equal(wooRecoveryUrlBlocked(policy, "https://store.ngrok-free.app"), true);
  assert.equal(wooRecoveryUrlBlocked(policy, "https://allowed.trycloudflare.com"), false);
  assert.equal(wooRecoveryUrlBlocked(policy, "https://child.allowed.trycloudflare.com"), true);
  assert.equal(wooRecoveryUrlBlocked(policy, "https://mytrycloudflare.com"), false);
  assert.equal(wooRecoveryUrlBlocked(policy, "https://store.example.com"), false);
  assert.equal(wooRecoveryUrlBlocked({ ...policy, enabled: false }, canonicalSiteUrl), false);
  assert.throws(() => wooRecoveryUrlBlocked({ ...policy, blockedHostSuffixes: "*.bad.test" }, canonicalSiteUrl), /INVALID_VALUE/);
});

test("blocked sandbox checkouts are acknowledged and notify support once; payment still reaches its publisher", async () => {
  const noticeKeys = new Set<string>();
  let updatedThreads = 0;
  let checkoutPublications = 0;
  let orderPublications = 0;
  const database = {
    platformConfiguration: {
      async findUnique({ where }: { where: { environment_key: { environment: string; key: string } } }) {
        assert.deepEqual(where.environment_key, { environment: "test", key: "woocommerce.recoveryUrlPolicy" });
        return { ...where.environment_key, value: policy, version: 1 };
      },
    },
    async $transaction(write: (tx: unknown) => Promise<void>) {
      await write({
        merchantSupportThread: {
          async createMany() { return { count: 1 }; },
          async findUniqueOrThrow() { return { id: "support-thread" }; },
          async updateMany() { updatedThreads++; },
        },
        merchantSupportMessage: {
          async createMany({ data }: { data: [{ sourceKey: string; systemCode: string; threadId: string }] }) {
            assert.equal(data[0].systemCode, WOO_RECOVERY_URL_BLOCKED);
            assert.equal(data[0].threadId, "support-thread");
            if (noticeKeys.has(data[0].sourceKey)) return { count: 0 };
            noticeKeys.add(data[0].sourceKey);
            return { count: 1 };
          },
        },
      });
    },
  };
  const handler = createWooCheckoutActivityRoute({
    authenticator: { async authenticate() { return principal; } },
    publisher: { async publish() { checkoutPublications++; return { duplicate: false, jobId: "checkout" }; } },
    orderPublisher: { async publish() { orderPublications++; return { duplicate: false, jobId: "order" }; } },
    recoveryUrlBlocked: createWooRecoveryUrlPolicy(database as unknown as Parameters<typeof createWooRecoveryUrlPolicy>[0], "test"),
    logger: { info() {}, warn() {}, error() {} } as never,
  });

  async function send(payload: unknown) {
    const body = JSON.stringify(payload);
    const req = Object.assign(Readable.from([body]), {
      method: "POST",
      url: "/v1/woocommerce/activity",
      rawHeaders: ["content-type", "application/json"],
    }) as unknown as IncomingMessage;
    let status = 0;
    let responseBody: string | undefined;
    const response = {
      writeHead(value: number) { status = value; },
      end(value: string) { responseBody = value; },
    } as unknown as ServerResponse;
    assert.equal(await handler.handle(req, response), true);
    return { status, body: JSON.parse(responseBody ?? "null") as unknown };
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await send(event), { status: 202, body: { status: "accepted" } });
  }
  assert.deepEqual(await send(orderPaid), { status: 202, body: { status: "accepted" } });
  assert.equal(checkoutPublications, 0);
  assert.equal(orderPublications, 1);
  assert.equal(noticeKeys.size, 1);
  assert.equal(updatedThreads, 1);
});
