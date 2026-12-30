import assert from "node:assert/strict";
import test from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { WooUnauthenticatedError } from "../../../../../src/auth/woo-installation/authenticator.js";
import { createMerchantRecoveryDetailRoute } from "../../../../../src/merchant/recoveries/detail/routes.js";

const principal = {
  installationId: "install",
  shopId: "shop",
  canonicalSiteUrl: "https://woo.example",
  credentialVersion: 1,
};
const summary = {
  schemaVersion: 1,
  id: "rec_1",
  timeZone: "UTC",
  status: "COMPLETED",
  value: { amount: "89.99", currency: "GBP", incomplete: false },
  customer: {
    firstName: "Ada",
    lastName: "Lovelace",
    email: "ada@example.test",
  },
  hasConversation: true,
  humanMessagingAllowed: true,
  humanMessagingStatus: "ACTIVE",
  basket: {
    items: [],
    recoveryTotal: { amount: "89.99", currency: "GBP" },
    unavailableReason: null,
  },
  conversation: {
    id: "conv_1",
    controlMode: "HUMAN",
    controlRevision: 2,
    lastInboundAt: null,
    windowExpiresAt: null,
    followUp: { sequence2Used: false, initiatedBy: null },
  },
  milestones: {
    detectedAt: "2026-10-09T15:44:00.000Z",
    messageSentAt: null,
    engagedAt: null,
    completedAt: null,
    expiredAt: null,
  },
};
const emptyPage = {
  schemaVersion: 1,
  items: [],
  previousCursor: null,
  nextCursor: null,
};
const emptySlot = { state: "MISSING", currentSequence: null, history: [] };
const emptyOutreach = {
  schemaVersion: 1,
  recoveryId: "rec_1",
  initial: emptySlot,
  followUp: emptySlot,
};
const emptyDeliverySlot = {
  ...emptySlot,
  retryStatus: "NONE",
  recordedNotBeforeAt: null,
  additionalAttemptsRecorded: 0,
  additionalAttemptsRemaining: 3,
};
const emptyDelivery = {
  schemaVersion: 1,
  recoveryId: "rec_1",
  initial: emptyDeliverySlot,
  followUp: emptyDeliverySlot,
};

function request(path: string, headers: string[] = [], method = "GET") {
  return {
    url: path,
    method,
    rawHeaders: headers,
  } as unknown as IncomingMessage;
}
function response() {
  let status = 0;
  let body = "";
  const headers: Record<string, string> = {};
  const output = {
    destroyed: false,
    headersSent: false,
    writeHead(code: number, values: Record<string, string>) {
      status = code;
      Object.assign(headers, values);
    },
    end(value: string) {
      body = value;
    },
  } as unknown as ServerResponse;
  return {
    output,
    result: () => ({
      status,
      headers,
      body: JSON.parse(body) as Record<string, unknown>,
    }),
  };
}
function setup({
  authError,
  serviceError,
  result,
}: { authError?: Error; serviceError?: Error; result?: unknown } = {}) {
  const calls: string[] = [];
  const replyLimitRequests: boolean[] = [];
  const instance = createMerchantRecoveryDetailRoute({
    authenticator: {
      authenticate: async () => {
        calls.push("auth");
        if (authError) throw authError;
        return principal;
      },
    } as never,
    service: {
      summary: async (...[, , , , , includeReplyLimit]: unknown[]) => {
        calls.push("summary");
        replyLimitRequests.push(includeReplyLimit === true);
        if (serviceError) throw serviceError;
        return result === undefined
          ? includeReplyLimit === true
            ? { ...summary, conversation: { ...summary.conversation, merchantReplyMaxLength: 3650 } }
            : summary
          : result;
      },
      messages: async () => {
        calls.push("messages");
        if (serviceError) throw serviceError;
        return result === undefined ? emptyPage : result;
      },
      related: async () => {
        calls.push("related");
        if (serviceError) throw serviceError;
        return result === undefined ? emptyPage : result;
      },
      delivery: async () => {
        calls.push("delivery");
        if (serviceError) throw serviceError;
        return result === undefined ? emptyDelivery : result;
      },
      outreach: async () => {
        calls.push("outreach");
        if (serviceError) throw serviceError;
        return result === undefined ? emptyOutreach : result;
      },
    } as never,
    logger: { info: () => {}, warn: () => {}, error: () => {} } as never,
  });
  return { instance, calls, replyLimitRequests };
}

test("includes the length only when the client opts in to the reply limit", async () => {
  const { instance, replyLimitRequests } = setup();
  const path = "/v1/merchant/recoveries/rec_1";
  const legacy = response();
  await instance.handle(request(path), legacy.output);
  assert.deepEqual(legacy.result().body.conversation, summary.conversation);

  const updated = response();
  const input = Object.assign(request(path), {
    headers: { "x-moda-merchant-reply-limit": "1" },
  });
  await instance.handle(input, updated.output);
  assert.equal(updated.result().status, 200);
  assert.deepEqual(updated.result().body.conversation, {
    ...summary.conversation,
    merchantReplyMaxLength: 3650,
  });
  assert.deepEqual(replyLimitRequests, [false, true]);
});

test("three authenticated read paths return private, bounded JSON", async () => {
  for (const [path, expected] of [
    ["/v1/merchant/recoveries/rec_1", "summary"],
    ["/v1/merchant/recoveries/rec_1/messages?window=latest", "messages"],
    ["/v1/merchant/recoveries/rec_1/related", "related"],
  ] as const) {
    const { instance, calls } = setup();
    const output = response();
    assert.equal(await instance.handle(request(path), output.output), true);
    assert.equal(output.result().status, 200);
    assert.equal(output.result().headers["cache-control"], "private, no-store");
    assert.deepEqual(calls, ["auth", expected]);
  }
});

test("authentication occurs before request validation; foreign/missing ID cannot leak existence", async () => {
  const unauth = setup({ authError: new WooUnauthenticatedError() });
  const first = response();
  await unauth.instance.handle(
    request("/v1/merchant/recoveries/rec_1"),
    first.output,
  );
  assert.equal(first.result().status, 401);
  const absent = setup({ result: null });
  const second = response();
  await absent.instance.handle(
    request("/v1/merchant/recoveries/rec_1"),
    second.output,
  );
  assert.equal(second.result().status, 404);
  assert.deepEqual(second.result().body, { error: "not_found" });
});

test("bad paths, bodies, query and unsafe response fail without returning secret content", async () => {
  const instance = setup().instance;
  assert.equal(
    await instance.handle(
      request("/v1/merchant/recoveries", [], "GET"),
      response().output,
    ),
    false,
  );
  assert.equal(
    await instance.handle(
      request("/v1/merchant/recoveries/rec_1", [], "POST"),
      response().output,
    ),
    false,
  );
  for (const path of [
    "/v1/merchant/recoveries/rec_1?cursor=abc",
    "/v1/merchant/recoveries/a%2Fb",
    "/v1/merchant/recoveries/rec_1/related?window=latest",
  ]) {
    const output = response();
    await instance.handle(request(path), output.output);
    assert.equal(output.result().status, 400);
  }
  const body = response();
  await instance.handle(
    request("/v1/merchant/recoveries/rec_1", ["Content-Length", "1"]),
    body.output,
  );
  assert.equal(body.result().status, 400);
  const secret = response();
  await setup({
    result: { ...summary, bearer: "super-secret" },
  }).instance.handle(request("/v1/merchant/recoveries/rec_1"), secret.output);
  assert.equal(secret.result().status, 409);
  assert.doesNotMatch(JSON.stringify(secret.result()), /super-secret/);
});

test("outreach read is authenticated, private, resource bound and rejects request parameters", async () => {
  const path = "/v1/merchant/recoveries/rec_1/outreach";
  const { instance, calls } = setup();
  const success = response();
  assert.equal(await instance.handle(request(path), success.output), true);
  assert.equal(success.result().status, 200);
  assert.equal(success.result().headers["cache-control"], "private, no-store");
  assert.deepEqual(success.result().body, emptyOutreach);
  assert.deepEqual(calls, ["auth", "outreach"]);
  for (const [options, code] of [
    [{ authError: new WooUnauthenticatedError() }, 401],
    [{ result: null }, 404],
    [{ result: { ...emptyOutreach, recoveryId: "foreign" } }, 409],
    [{ result: { ...emptyOutreach, recipient: "private-phone" } }, 409],
  ] as const) {
    const output = response();
    await setup(options).instance.handle(request(path), output.output);
    assert.equal(output.result().status, code);
    assert.doesNotMatch(
      JSON.stringify(output.result()),
      /private-phone|foreign/,
    );
  }
  for (const bad of [
    request(`${path}?shopId=other`),
    request(path, ["Content-Length", "1"]),
  ]) {
    const output = response();
    await instance.handle(bad, output.output);
    assert.equal(output.result().status, 400);
  }
  assert.equal(
    await instance.handle(request(path, [], "POST"), response().output),
    false,
  );
});

test("delivery read is independently authenticated and rejects mutations, cross-tenant IDs and unsafe responses", async () => {
  const path = "/v1/merchant/recoveries/rec_1/delivery";
  const { instance, calls } = setup();
  const success = response();
  assert.equal(await instance.handle(request(path), success.output), true);
  assert.equal(success.result().status, 200);
  assert.deepEqual(success.result().body, emptyDelivery);
  assert.equal(success.result().headers["cache-control"], "private, no-store");
  assert.deepEqual(calls, ["auth", "delivery"]);
  for (const [options, code] of [
    [{ authError: new WooUnauthenticatedError() }, 401],
    [{ result: null }, 404],
    [{ result: { ...emptyDelivery, recoveryId: "foreign" } }, 409],
    [
      {
        result: {
          ...emptyDelivery,
          initial: {
            ...emptyDeliverySlot,
            evidenceReference: "private-repair-evidence",
          },
        },
      },
      409,
    ],
    [{ serviceError: new Error("private-provider-error") }, 500],
  ] as const) {
    const output = response();
    await setup(options).instance.handle(request(path), output.output);
    assert.equal(output.result().status, code);
    assert.doesNotMatch(
      JSON.stringify(output.result()),
      /foreign|private-repair-evidence|private-provider-error/,
    );
  }
  for (const invalid of [
    request(`${path}?shopId=foreign`),
    request(path, ["Content-Length", "1"]),
  ]) {
    const output = response();
    await instance.handle(invalid, output.output);
    assert.equal(output.result().status, 400);
  }
  for (const method of ["POST", "PUT", "DELETE", "PATCH"])
    assert.equal(
      await instance.handle(request(path, [], method), response().output),
      false,
    );
});
