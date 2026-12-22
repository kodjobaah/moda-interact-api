import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import test from "node:test";
import type { Prisma, PrismaClient } from "@prisma/client";
import { createLogger } from "@modainteract/moda-interact-shared/logging";
import { createPublicPricingRoute } from "../../../../src/billing/public-pricing/routes.js";
import { composeApiRoutes } from "../../../../src/composition/routes.js";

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
  async function request(path: string, method = "GET") {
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

  const endpoint = "/v1/public/pricing";
  const result = await request(`${endpoint}?locale=de`);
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

  const invalid = await request(`${endpoint}?locale=de&locale=en`);
  assert.equal(invalid.status, 400);
  assert.deepEqual(invalid.json(), { error: "invalid_locale" });
  assert.equal(reads, 1);
  assert.equal((await request(endpoint, "POST")).status, 404);

  available = false;
  const unavailable = await request(`${endpoint}?locale=de`);
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.get("cache-control"), "no-store");
  assert.deepEqual(unavailable.json(), { error: "pricing_unavailable" });
});
