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
  isStripeCheckoutId,
  StripeBillingClient,
} from "../billing/stripe/client.js";
import { createStripeBillingWebhookRoute } from "../billing/stripe/webhook-route.js";
import {
  createStripeTopUpCheckoutRoute,
  StripeTopUpCheckoutService,
} from "../billing/stripe/top-up-checkout.js";
import type { ApiPlatformConfigurationReader } from "../platform-configuration/service.js";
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
  platformConfiguration?: WooBillingConfigurationReader &
    Pick<
      ApiPlatformConfigurationReader,
      "readWooBillingProvider" | "requireStripeBillingConfiguration"
    >;
}): readonly ApiRouteHandler[] {
  const { prisma, authenticator, logger, wooBilling, platformConfiguration } =
    options;
  const resolveProvider = async (
    shopId: string,
    useExistingSubscription: boolean,
  ) => {
    if (!platformConfiguration)
      throw new Error("billing_configuration_unavailable");
    const current = useExistingSubscription
      ? await prisma.subscription.findUnique({
          where: { shopId },
          select: { providerSubscriptionId: true },
        })
      : null;
    const reference = current?.providerSubscriptionId;
    const useStripe = reference
      ? isStripeCheckoutId(reference)
      : (await platformConfiguration.readWooBillingProvider()) === "stripe";
    if (useStripe)
      return new StripeBillingClient(
        await platformConfiguration.requireStripeBillingConfiguration(),
      );
    return new WooBillingClient(
      await resolveWooBillingConfiguration(
        platformConfiguration,
        wooBilling,
        logger,
        "command",
      ),
      fetch,
      logger,
    );
  };
  return [
    ...(platformConfiguration
      ? [
          createStripeBillingWebhookRoute({
            prisma,
            resolveConfiguration: () =>
              platformConfiguration.requireStripeBillingConfiguration(),
            logger,
          }),
          createStripeTopUpCheckoutRoute(
            authenticator,
            new StripeTopUpCheckoutService(
              prisma,
              async () =>
                new StripeBillingClient(
                  await platformConfiguration.requireStripeBillingConfiguration(),
                ),
            ),
          ),
        ]
      : []),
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
      ...(platformConfiguration
        ? {
            recurringSubscriptionCommandService:
              new RecurringSubscriptionCommandService(
                prisma,
                (principal, kind) =>
                  resolveProvider(
                    principal.shopId,
                    kind !== "SUBSCRIPTION_CREATE",
                  ),
              ),
            recoveryCreditPurchaseCommandService:
              new RecoveryCreditPurchaseCommandService(prisma, (principal) =>
                resolveProvider(principal.shopId, true),
              ),
          }
        : {}),
      authenticator,
      logger,
    }),
  ];
}
