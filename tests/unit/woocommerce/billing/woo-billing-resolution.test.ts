import assert from "node:assert/strict";
import test from "node:test";
import { resolveWooBillingConfiguration } from "../../../../src/composition/woo-billing-configuration.js";
import { wooBillingTarget } from "../../../../src/woocommerce/billing/woo-billing-config.js";
import { WooBillingClient } from "../../../../src/woocommerce/billing/woo-billing-client.js";
import type { WooBillingEnvironmentPolicy } from "../../../../src/platform-configuration/service.js";
import { RecurringSubscriptionCommandService } from "../../../../src/billing/commands/recurring-subscription-command.service.js";
import { RecoveryCreditPurchaseCommandService } from "../../../../src/billing/commands/recovery-credit-purchase-command.service.js";
import { RecurringBillingCommandError } from "../../../../src/billing/commands/recurring-command-error.js";
import { RecoveryCreditPurchaseCommandError } from "../../../../src/billing/commands/recovery-credit-command-error.js";
import { RecurringOutcomePersistence } from "../../../../src/billing/commands/recurring-outcome.js";
import { RecoveryCreditOutcomePersistence } from "../../../../src/billing/commands/recovery-credit-outcome.js";

// A rejected preflight must not materialize any billing intent (or even start a DB transaction).
test("new recurring and one-time commands fail before persistence when sealed credentials are unavailable", async () => {
  let resolutions = 0;
  let transactions = 0;
  const database = {
    async $transaction() {
      transactions++;
      throw Error("not called");
    },
  };
  const missing = async () => {
    resolutions++;
    throw Error("private-credential-value");
  };
  const recurring = new RecurringSubscriptionCommandService(
    database as never,
    missing,
  );
  const oneTime = new RecoveryCreditPurchaseCommandService(
    database as never,
    missing,
  );
  for (const command of [
    () => recurring.create({} as never, "key", "plan"),
    () => recurring.switchPlan({} as never, "key", "plan"),
    () => recurring.cancel({} as never, "key"),
  ]) {
    await assert.rejects(
      command(),
      (error: unknown) =>
        error instanceof RecurringBillingCommandError &&
        error.statusCode === 503 &&
        error.code === "billing_provider_unavailable" &&
        !error.message.includes("private-credential-value"),
    );
  }
  await assert.rejects(
    oneTime.initiate({} as never, "key", "usage"),
    (error: unknown) =>
      error instanceof RecoveryCreditPurchaseCommandError &&
      error.statusCode === 503 &&
      error.code === "billing_provider_unavailable" &&
      !error.message.includes("private-credential-value"),
  );
  assert.equal(resolutions, 4);
  assert.equal(transactions, 0);
});

test("billing resolves saved policy per operation and falls back only when absent", async () => {
  const events: [string, Record<string, unknown> | undefined][] = [];
  const capture = (event: string, fields?: Record<string, unknown>) => {
    events.push([event, fields]);
  };
  const logger = { info: capture, warn: capture };
  const fallback = wooBillingTarget("production");
  let policy: WooBillingEnvironmentPolicy | null = {
    environment: "sandbox",
    version: 2,
  };
  let credentialReads = 0;
  const reader = {
    readWooBillingEnvironment: async () => policy,
    requireWooBillingCredentials: async () => {
      credentialReads++;
      return { apiKey: "key-canary", apiSecret: "secret-canary" };
    },
  };

  const sandbox = await resolveWooBillingConfiguration(
    reader,
    fallback,
    logger,
    "command",
  );
  assert.equal(
    sandbox.baseUrl,
    "https://sandbox.woocommerce.com/wp-json/wccom/billing/1.0/",
  );
  assert.deepEqual(events.at(-1), [
    "billing.woocommerce.configuration.selected",
    {
      purpose: "command",
      providerEnvironment: "sandbox",
      providerBaseUrl: sandbox.baseUrl,
      environmentSource: "platform_configuration",
      configurationVersion: 2,
      credentialsConfigurationKey: "woocommerce.billing",
    },
  ]);

  policy = { environment: "production", version: 3 };
  const production = await resolveWooBillingConfiguration(
    reader,
    null,
    logger,
    "webhook",
  );
  assert.equal(production.baseUrl, fallback.baseUrl);

  policy = null;
  assert.equal(
    (await resolveWooBillingConfiguration(reader, fallback, logger, "command"))
      .environment,
    "production",
  );
  assert.equal(events.at(-1)?.[1]?.environmentSource, "environment_variable");
  await assert.rejects(
    resolveWooBillingConfiguration(reader, null, logger, "command"),
    /billing_configuration_unavailable/,
  );
  await assert.rejects(
    resolveWooBillingConfiguration(
      {
        ...reader,
        readWooBillingEnvironment: async () => {
          throw new Error("invalid_policy");
        },
      },
      fallback,
      logger,
      "command",
    ),
    /invalid_policy/,
  );
  assert.equal(credentialReads, 3);
  assert.doesNotMatch(JSON.stringify(events), /key-canary|secret-canary/);
});

test("a configured sandbox endpoint uses the saved billing credentials", async () => {
  const origin = "https://wiremock.example";
  const basePath = "/wp-json/wccom/billing/1.0";
  const reader = {
    readWooBillingEnvironment:
      async (): Promise<WooBillingEnvironmentPolicy> => ({
        environment: "sandbox",
        sandboxBaseUrl: origin + basePath,
        version: 1,
      }),
    requireWooBillingCredentials: async () => ({
      apiKey: "configured-key",
      apiSecret: "configured-secret",
    }),
  };
  const logger = { info() {}, warn() {} };
  const config = await resolveWooBillingConfiguration(
    reader,
    null,
    logger,
    "command",
  );
  const client = new WooBillingClient(config, async (url, options) => {
    assert.equal(String(url), origin + basePath + "/subscriptions/fixture-id");
    const headers = new Headers(options?.headers);
    assert.equal(
      headers.get("authorization"),
      "Basic " +
        Buffer.from("configured-key:configured-secret").toString("base64"),
    );
    return new Response(null, { status: 204 });
  });
  assert.equal(client.confirmationOrigin, origin);
  await client.cancelSubscription("fixture-id");
  const reply = {
    id: "d3b00000-0000-4000-8000-000000000001",
    confirmation_url: origin + "/checkout/example",
  };
  const subscription = new RecurringOutcomePersistence(
    {} as never,
    config.environment,
    client.confirmationOrigin,
  );
  const charge = new RecoveryCreditOutcomePersistence(
    {} as never,
    config.environment,
    client.confirmationOrigin,
  );
  assert.equal(
    subscription.validateSubscriptionEvidence(
      reply,
      "SUBSCRIPTION_CREATE",
      null,
    ).confirmationUrl,
    reply.confirmation_url,
  );
  assert.equal(
    charge.validateChargeResponse(reply).confirmationUrl,
    reply.confirmation_url,
  );
  assert.throws(
    () =>
      charge.validateChargeResponse({
        ...reply,
        confirmation_url: "https://other.example/checkout/example",
      }),
    /PROVIDER_REDIRECT_INVALID/,
  );
  assert.equal(
    (await resolveWooBillingConfiguration(reader, null, logger, "webhook"))
      .apiSecret,
    config.apiSecret,
  );
});
