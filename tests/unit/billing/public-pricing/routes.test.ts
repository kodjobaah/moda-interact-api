import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import test from "node:test";
import type { Prisma, PrismaClient } from "@prisma/client";
import { createLogger } from "@modainteract/moda-interact-shared/logging";
import { createPublicPricingRoute } from "../../../../src/billing/public-pricing/routes.js";
import { composeApiRoutes } from "../../../../src/composition/routes.js";

async function request(
  routes: ReturnType<typeof composeApiRoutes>,
  path: string,
  method = "GET",
) {
  const request = { method, url: path } as IncomingMessage;
  const headers = new Headers();
  let status = 404;
  let body = "";
  const response = {
    setHeader(name: string, value: string) {
      headers.set(name, value);
    },
    writeHead(code: number, values: Record<string, string>) {
      status = code;
      for (const [name, value] of Object.entries(values))
        headers.set(name, value);
    },
    end(value: string) {
      body = value;
    },
  } as unknown as ServerResponse;
  for (const route of routes) {
    if (await route.handle(request, response)) break;
  }
  return { status, headers, json: () => JSON.parse(body) as unknown };
}

test("public pricing serves only published catalogue data for the requested locale", async () => {
  let reads = 0;
  let available = true;
  const prisma = {
    $transaction: (
      read: (transaction: unknown) => unknown,
      options: unknown,
    ) => {
      assert.deepEqual(options, { isolationLevel: "RepeatableRead" });
      return read({
        merchantPricingPlan: {
          findMany: async ({
            where,
            orderBy,
            select,
          }: Prisma.MerchantPricingPlanFindManyArgs) => {
            reads++;
            assert.deepEqual(where, {
              isActive: true,
              publicationStatus: "READY",
            });
            assert.deepEqual(orderBy, { cataloguePosition: "asc" });
            assert.ok(select && typeof select.translations === "object");
            assert.deepEqual(select.translations.where, { locale: "de" });
            assert.ok(
              !select.id &&
                !select.shopifyPlanHandle &&
                !select.economicsOverrideReason,
            );
            if (!available) throw new Error("private connection details");
            return [
              {
                displayName: "Starter",
                planKind: "PAID_METERED",
                featured: false,
                recurringAmountMinor: 3500,
                currency: "USD",
                includedRecoveryCredits: 10,
                allowancePeriod: "EVERY_30_DAYS",
                translations: [{ merchantDescription: "Für kleine Shops" }],
                highlights: [
                  {
                    translations: [
                      {
                        merchantTitle: "Im Tarif enthalten",
                        merchantDescription: "Warenkorbwiederherstellung",
                      },
                    ],
                  },
                ],
                usageEvents: [
                  {
                    currency: "USD",
                    creditsGrantedPerUnit: 5,
                    fixedUnitAmountMinor: 1400,
                  },
                ],
              },
            ];
          },
        },
      });
    },
  } as unknown as PrismaClient;
  const logger = createLogger({
    serviceName: "pricing-test",
    environment: "test",
  });
  const otherRoute = {
    async handle() {
      return false;
    },
  };
  const routes = composeApiRoutes({
    wooBillingWebhook: otherRoute,
    wooInstallation: otherRoute,
    merchant: [],
    billing: [],
    publicPricing: createPublicPricingRoute(prisma, logger),
  });

  const endpoint = "/v1/public/pricing";
  const result = await request(routes, `${endpoint}?locale=de`);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("access-control-allow-origin"), "*");
  assert.equal(result.headers.get("content-language"), "de");
  assert.equal(result.headers.get("cache-control"), "public, max-age=60");
  assert.deepEqual(result.json(), {
    schemaVersion: 1,
    locale: "de",
    plans: [
      {
        displayName: "Starter",
        planKind: "PAID_METERED",
        featured: false,
        recurringAmountMinor: 3500,
        currency: "USD",
        includedRecoveryCredits: 10,
        allowancePeriod: "EVERY_30_DAYS",
        description: "Für kleine Shops",
        highlights: [
          {
            title: "Im Tarif enthalten",
            description: "Warenkorbwiederherstellung",
          },
        ],
        topUps: [{ credits: 5, amountMinor: 1400, currency: "USD" }],
      },
    ],
  });

  const invalid = await request(routes, `${endpoint}?locale=de&locale=en`);
  assert.equal(invalid.status, 400);
  assert.deepEqual(invalid.json(), { error: "invalid_locale" });
  assert.equal(reads, 1);
  assert.equal((await request(routes, endpoint, "POST")).status, 404);

  available = false;
  const unavailable = await request(routes, `${endpoint}?locale=de`);
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.get("cache-control"), "no-store");
  assert.deepEqual(unavailable.json(), { error: "pricing_unavailable" });
});

test("public promotions list active general offers in the requested language", async () => {
  const claimClosesAt = new Date("2027-01-22T23:59:00.000Z");
  let includeCampaign = true;
  const prisma = {
    $transaction: (
      read: (transaction: unknown) => unknown,
      options: unknown,
    ) => {
      assert.deepEqual(options, { isolationLevel: "RepeatableRead" });
      return read({
        merchantPricingPlan: {
          findMany: async ({
            where,
          }: Prisma.MerchantPricingPlanFindManyArgs) => {
            assert.deepEqual(where, {
              isActive: true,
              publicationStatus: "READY",
            });
            return [{ shopifyPlanHandle: "starter", displayName: "Starter" }];
          },
        },
        promotionCampaign: {
          findMany: async ({
            where,
            select,
          }: Prisma.PromotionCampaignFindManyArgs) => {
            const start = where?.startsAt;
            assert.ok(
              start &&
                typeof start === "object" &&
                "lte" in start &&
                start.lte instanceof Date,
            );
            assert.deepEqual(where, {
              status: "ACTIVE",
              startsAt: { lte: start.lte },
              expiresAt: { gt: start.lte },
              targetShopId: null,
              translations: { some: { locale: "de" } },
              OR: [
                { scope: "GLOBAL" },
                {
                  scope: "PLAN",
                  targetPlan: {
                    is: {
                      active: true,
                      shopifyPlanHandle: { in: ["starter"] },
                    },
                  },
                },
              ],
            });
            assert.ok(select && typeof select.translations === "object");
            assert.deepEqual(select.translations.where, { locale: "de" });
            assert.ok(!select.id && !select.name && !select.targetShop);
            return includeCampaign
              ? [
                  {
                    eligibilityType: "FIRST_PAID_BILLING_CYCLE",
                    quantity: 5,
                    expiresAt: claimClosesAt,
                    targetPlan: { shopifyPlanHandle: "starter" },
                    translations: [
                      {
                        merchantTitle: "5 Bonusguthaben für Starter",
                        merchantDescription:
                          "Im ersten bezahlten Abrechnungszeitraum einlösbar.",
                      },
                    ],
                  },
                ]
              : [];
          },
        },
      });
    },
  } as unknown as PrismaClient;
  const logger = createLogger({
    serviceName: "promotions-test",
    environment: "test",
  });
  const routes = [createPublicPricingRoute(prisma, logger)];
  const endpoint = "/v1/public/promotions?locale=de";
  const result = await request(routes, endpoint);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("access-control-allow-origin"), "*");
  assert.equal(result.headers.get("content-language"), "de");
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.deepEqual(result.json(), {
    schemaVersion: 1,
    locale: "de",
    promotions: [
      {
        title: "5 Bonusguthaben für Starter",
        description: "Im ersten bezahlten Abrechnungszeitraum einlösbar.",
        recoveryCredits: 5,
        eligibilityType: "FIRST_PAID_BILLING_CYCLE",
        planName: "Starter",
        claimClosesAt: claimClosesAt.toISOString(),
      },
    ],
  });

  includeCampaign = false;
  assert.deepEqual((await request(routes, endpoint)).json(), {
    schemaVersion: 1,
    locale: "de",
    promotions: [],
  });
  assert.equal((await request(routes, endpoint, "POST")).status, 404);
});
