import { createLogger } from "@modainteract/moda-interact-shared/logging";
import { WooInstallationAuthenticator } from "./auth/woo-installation/authenticator.js";
import { createPublicPricingRoute } from "./billing/public-pricing/routes.js";
import { createBillingRoutes } from "./composition/billing.js";
import { createMerchantRoutes } from "./composition/merchant.js";
import { composeApiRoutes } from "./composition/routes.js";
import { createWooRoutes } from "./composition/woocommerce.js";
import { createDatabase } from "./database.js";
import { loadRuntimeConfig } from "./runtime-config.js";
import { createApiRuntime, registerShutdownHandlers } from "./server.js";
import { createWooCheckoutRedisProducer } from "./woocommerce/activity/redis-producer.js";
import { createApiPlatformConfigurationReader } from "./platform-configuration/composition.js";
import { startRecoveryTemplateAssignmentRepair } from "./merchant/recovery-templates/assignment-repair.js";
import { MerchantSupportTranslationDispatcher } from "./merchant/support/translation-queue.js";

const logger = createLogger({
  serviceName: "moda-interact-api",
  environment: process.env.NODE_ENV?.trim() || "development",
});

async function main(): Promise<void> {
  try {
    const config = loadRuntimeConfig(process.env);
    const deploymentEnvironment =
      config.deploymentEnvironment ?? config.environment;
    const database = createDatabase(config.databaseUrl);
    const authenticator = new WooInstallationAuthenticator(database.prisma);
    const platformConfiguration = createApiPlatformConfigurationReader({
      prisma: database.prisma,
      environment: deploymentEnvironment,
      logger,
    });
    const supportTranslations = new MerchantSupportTranslationDispatcher(
      process.env.REDIS_URL,
      logger,
    );
    const activityQueues = createWooCheckoutRedisProducer(
      process.env.REDIS_URL,
    );
    const merchant = createMerchantRoutes({
      prisma: database.prisma,
      authenticator,
      logger,
      environment: config.environment,
      platformConfiguration,
      supportTranslationDispatch: supportTranslations,
      readWooInitialDueTimes: activityQueues.readWooInitialDueTimes,
    });
    const billing = createBillingRoutes({
      prisma: database.prisma,
      authenticator,
      logger,
      wooBilling: config.wooBilling,
      platformConfiguration,
    });
    const woo = createWooRoutes({
      prisma: database.prisma,
      config,
      authenticator,
      logger,
      platformConfiguration,
      checkoutPublisher: activityQueues.publisher,
      orderPublisher: activityQueues.orderPublisher,
      recordCheckoutChoice: activityQueues.recordCheckoutChoice,
    });
    const handlers = composeApiRoutes({
      ...(woo.restRead ? { wooRestRead: woo.restRead } : {}),
      wooBillingWebhook: woo.billingWebhook,
      wooActivity: woo.activity,
      wooConsent: woo.consent,
      wooConsentStatus: woo.consentStatus,
      wooShopBrand: woo.shopBrand,
      wooRecoverySelection: woo.recoverySelection,
      wooRecoveryRestore: woo.recoveryRestore,
      publicPricing: createPublicPricingRoute(database.prisma, logger),
      merchant,
      billing,
      wooInstallation: woo.installation,
    });
    let closeTemplateRepair: (() => Promise<void>) | undefined;
    const runtime = createApiRuntime(
      config,
      database,
      logger,
      handlers,
      async () => {
        await Promise.all([
          closeTemplateRepair?.(),
          activityQueues.close(),
          supportTranslations.close(),
        ]);
      },
    );
    registerShutdownHandlers(runtime);
    await runtime.start();
    closeTemplateRepair = startRecoveryTemplateAssignmentRepair({
      database: database.prisma,
      environment: deploymentEnvironment,
      logger,
    });
  } catch (error) {
    logger.error("api.startup.failed", {
      error,
      errorName: error instanceof Error ? error.name : typeof error,
      errorMessage: error instanceof Error ? error.message : String(error),
      errorStack: error instanceof Error ? error.stack : undefined,
      errorCause: error instanceof Error ? error.cause : undefined,
    });
    process.exitCode = 1;
  }
}

void main();
