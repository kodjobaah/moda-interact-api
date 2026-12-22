import {
  parseCredentialKeyring,
  resolveActiveCredentialKey,
  type CredentialKeyring,
} from "@modainteract/moda-interact-shared/security/credentials/node";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import {
  createApiPlatformConfigurationService,
  type ApiPlatformConfigurationReader,
} from "./service.js";
import {
  ApiPlatformConfigurationError,
  type ApiConfigurationKey,
} from "./errors.js";

export type TransactionConfigurationDatabase = Pick<
  Prisma.TransactionClient,
  "platformConfiguration"
>;
export type TransactionMessagingSenderFactory = (
  tx: TransactionConfigurationDatabase,
) => Pick<ApiPlatformConfigurationReader, "readMessagingSenderWabaId">;

/** Per-operation root keyring resolution. Root material is deployment-owned, never DB-owned. */
export function createApiPlatformConfigurationReader(input: {
  prisma:
    | Pick<PrismaClient, "platformConfiguration">
    | TransactionConfigurationDatabase;
  environment: string;
  unsealEnvironment?: Readonly<NodeJS.ProcessEnv>;
  /** Inject the existing API shared logger; no additional logger or credential serialization. */
  logger?: Pick<StructuredLogger, "info" | "warn" | "error">;
}): ApiPlatformConfigurationReader {
  const unsealEnvironment = input.unsealEnvironment ?? process.env;
  const service = () => {
    let unsealKeyring: CredentialKeyring | undefined;
    try {
      unsealKeyring = parseCredentialKeyring(
        unsealEnvironment.MODA_ENCRYPTION_KEYS_JSON,
      );
      resolveActiveCredentialKey(
        unsealKeyring,
        unsealEnvironment.MODA_ENCRYPTION_ACTIVE_KEY_ID,
      );
    } catch {
      /* The API-001 service fails closed when a sealed operation has no root. */
    }
    return createApiPlatformConfigurationService({
      database: {
        platformConfiguration: {
          findUnique: (args) =>
            input.prisma.platformConfiguration.findUnique({
              where: args.where,
              select: args.select,
            }),
        },
      },
      encryptionEnvironment: unsealEnvironment,
      environment: input.environment,
      ...(unsealKeyring ? { unsealKeyring } : {}),
    });
  };
  /** Use the shared logger for operation outcomes and original failure diagnostics. */
  function logRead(
    level: "info" | "warn" | "error",
    fields: Record<string, unknown>,
  ): void {
    try {
      input.logger?.[level]("api.platform_configuration.read", fields);
    } catch {
      /* Logging is diagnostic and must not affect configuration reads. */
    }
  }

  async function observedRead<T>(
    key: ApiConfigurationKey,
    operation: string,
    read: () => Promise<T>,
  ): Promise<T> {
    try {
      const result = await read();
      logRead("info", { key, operation, outcome: "success" });
      return result;
    } catch (error) {
      if (error instanceof ApiPlatformConfigurationError) {
        logRead("warn", {
          key,
          operation,
          outcome: "failed",
          reasonCode: error.code,
          errorName: error.name,
          errorMessage: error.message,
          errorStack: error.stack,
          errorCause: error.cause,
        });
      } else {
        logRead("error", {
          key,
          operation,
          outcome: "failed",
          reasonCode: "UNEXPECTED",
          errorName: error instanceof Error ? error.name : typeof error,
          errorMessage: error instanceof Error ? error.message : String(error),
          errorStack: error instanceof Error ? error.stack : undefined,
          errorCause: error instanceof Error ? error.cause : undefined,
        });
      }
      throw error;
    }
  }
  return Object.freeze({
    requireGoogleTranslationKey: () => service().requireGoogleTranslationKey(),
    readWooBillingEnvironment: () =>
      observedRead(
        "woocommerce.billingEnvironment",
        "read_billing_environment",
        () => service().readWooBillingEnvironment(),
      ),
    requireWooBillingCredentials: () =>
      observedRead("woocommerce.billing", "require_billing_credentials", () =>
        service().requireWooBillingCredentials(),
      ),
    readWooBillingProvider: () =>
      observedRead("woocommerce.billingProvider", "read_billing_provider", () =>
        service().readWooBillingProvider(),
      ),
    requireStripeBillingConfiguration: () =>
      observedRead(
        "stripe.billing",
        "require_stripe_billing_configuration",
        () => service().requireStripeBillingConfiguration(),
      ),
    readMerchantKnowledgeUploadPolicy: () =>
      observedRead("merchant.knowledge.r2", "read_upload_policy", () =>
        service().readMerchantKnowledgeUploadPolicy(),
      ),
    requireMerchantKnowledgeR2Configuration: () =>
      observedRead("merchant.knowledge.r2", "require_r2_configuration", () =>
        service().requireMerchantKnowledgeR2Configuration(),
      ),
    requireCommerceConnectionSecurity: () =>
      observedRead(
        "commerce.connectionKeys",
        "require_connection_security",
        () => service().requireCommerceConnectionSecurity(),
      ),
    readMessagingSenderWabaId: () =>
      observedRead("messaging.sender", "read_sender_waba", () =>
        service().readMessagingSenderWabaId(),
      ),
    requireMetaWebhookSecrets: () =>
      observedRead("messaging.meta", "require_webhook_secrets", () =>
        service().requireMetaWebhookSecrets(),
      ),
  });
}

/** Bind the existing reader implementation to each caller-owned transaction. */
export function createTransactionMessagingSenderFactory(input: {
  environment: string;
  unsealEnvironment?: Readonly<NodeJS.ProcessEnv>;
  logger?: Pick<StructuredLogger, "info" | "warn" | "error">;
}): TransactionMessagingSenderFactory {
  return (tx) => createApiPlatformConfigurationReader({ ...input, prisma: tx });
}
