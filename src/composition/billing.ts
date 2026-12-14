import type { PrismaClient } from "@prisma/client";
import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import type { ApiRouteHandler } from "../http/route-handler.js";
import type { WooInstallationAuthenticator } from "../auth/woo-installation/authenticator.js";
import type { RuntimeConfig } from "../runtime-config.js";
import { BillingPresentationReadService } from "../billing/presentation/billing-read.service.js";
import { BillingPlanCatalogueReadService } from "../billing/presentation/plan-catalogue-read.service.js";
import { createBillingReadRoutes } from "../billing/presentation/routes.js";
import { WooPurchaseHistoryReadService } from "../billing/purchase-history/service.js";
import { createWooPurchaseHistoryRoute } from "../billing/purchase-history/routes.js";
import { RecurringSubscriptionCommandService } from "../billing/commands/recurring-subscription-command.service.js";
import { RecoveryCreditPurchaseCommandService } from "../billing/commands/recovery-credit-purchase-command.service.js";
import { createBillingCommandRoutes } from "../billing/commands/routes.js";
import { WooBillingClient } from "../woocommerce/billing/woo-billing-client.js";
import {
  resolveWooBillingConfiguration,
  type WooBillingConfigurationReader,
} from "./woo-billing-configuration.js";

/** Read and command routes use the same installed principal but retain independent request validation. */
export function createBillingRoutes(options: {
  prisma: PrismaClient;
  authenticator: WooInstallationAuthenticator;
  logger: StructuredLogger;
  wooBilling: RuntimeConfig["wooBilling"];
  platformConfiguration?: WooBillingConfigurationReader;
}): readonly ApiRouteHandler[] {
  const { prisma, authenticator, logger, wooBilling, platformConfiguration } =
    options;
  const resolveWooBillingClient = platformConfiguration
    ? async () =>
        new WooBillingClient(
          await resolveWooBillingConfiguration(
            platformConfiguration,
            wooBilling,
            logger,
            "command",
          ),
          fetch,
          logger,
        )
    : undefined;
  return [
    createWooPurchaseHistoryRoute({
      authenticator,
      service: new WooPurchaseHistoryReadService(prisma),
      logger,
    }),
    createBillingReadRoutes({
      billingReadService: new BillingPresentationReadService(prisma),
      billingPlanCatalogueReadService: new BillingPlanCatalogueReadService(
        prisma,
        logger,
      ),
      authenticator,
      logger,
    }),
    createBillingCommandRoutes({
      ...(resolveWooBillingClient
        ? {
            recurringSubscriptionCommandService:
              new RecurringSubscriptionCommandService(
                prisma,
                resolveWooBillingClient,
              ),
            recoveryCreditPurchaseCommandService:
              new RecoveryCreditPurchaseCommandService(
                prisma,
                resolveWooBillingClient,
              ),
          }
        : {}),
      authenticator,
      logger,
    }),
  ];
}
