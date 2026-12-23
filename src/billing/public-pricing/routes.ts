import type { PrismaClient } from "@prisma/client";
import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import { sendNoStoreJson } from "../../http/response.js";
import type { ApiRouteHandler } from "../../http/route-handler.js";
import { parsePresentationLocale } from "../presentation/plan-catalogue-read.service.js";
import {
  isPublicPricingLocale,
  readPublicPricingCatalogue,
  readPublicPromotionCatalogue,
} from "./catalogue.js";

type PublicCatalogueRoute = {
  read: (
    database: Pick<PrismaClient, "$transaction">,
    locale: string,
  ) => Promise<unknown>;
  error: string;
  event: string;
  cacheControl: string;
};

const publicCatalogues = new Map<string, PublicCatalogueRoute>([
  [
    "/v1/public/pricing",
    {
      read: readPublicPricingCatalogue,
      error: "pricing_unavailable",
      event: "billing.public_pricing.unavailable",
      cacheControl: "public, max-age=60",
    },
  ],
  [
    "/v1/public/promotions",
    {
      read: readPublicPromotionCatalogue,
      error: "promotions_unavailable",
      event: "billing.public_promotions.unavailable",
      cacheControl: "no-store",
    },
  ],
]);

export function createPublicPricingRoute(
  database: Pick<PrismaClient, "$transaction">,
  logger: StructuredLogger,
): ApiRouteHandler {
  return {
    async handle(request, response) {
      const url = new URL(request.url ?? "/", "http://localhost");
      const route = publicCatalogues.get(url.pathname);
      if (request.method !== "GET" || !route) {
        return false;
      }

      response.setHeader("Access-Control-Allow-Origin", "*");
      const requestedLocales = url.searchParams.getAll("locale");
      let locale: string;
      try {
        locale = parsePresentationLocale(requestedLocales[0] ?? "en");
      } catch {
        sendNoStoreJson(response, 400, { error: "invalid_locale" });
        return true;
      }
      if (requestedLocales.length > 1 || !isPublicPricingLocale(locale)) {
        sendNoStoreJson(response, 400, { error: "invalid_locale" });
        return true;
      }

      try {
        const catalogue = await route.read(database, locale);
        if (response.destroyed || response.headersSent) return true;
        response.writeHead(200, {
          "cache-control": route.cacheControl,
          "content-type": "application/json; charset=utf-8",
          "content-language": locale,
          "x-content-type-options": "nosniff",
        });
        response.end(JSON.stringify(catalogue));
      } catch (error) {
        logger.warn(route.event, {
          locale,
          errorName: error instanceof Error ? error.name : typeof error,
        });
        sendNoStoreJson(response, 503, { error: route.error });
      }
      return true;
    },
  };
}
