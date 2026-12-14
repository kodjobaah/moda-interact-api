import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import type { ApiPlatformConfigurationReader } from "../platform-configuration/service.js";
import {
  wooBillingTarget,
  type WooBillingConfig,
  type WooBillingTarget,
} from "../woocommerce/billing/woo-billing-config.js";

export type WooBillingConfigurationReader = Pick<
  ApiPlatformConfigurationReader,
  "readWooBillingEnvironment" | "requireWooBillingCredentials"
>;

export async function resolveWooBillingConfiguration(
  reader: WooBillingConfigurationReader,
  deploymentFallback: WooBillingTarget | null,
  logger: Pick<StructuredLogger, "info" | "warn">,
  purpose: "command" | "webhook",
): Promise<WooBillingConfig> {
  const policy = await reader.readWooBillingEnvironment();
  const target = policy
    ? wooBillingTarget(policy.environment, policy.sandboxBaseUrl)
    : deploymentFallback;
  if (!target) {
    logger.warn("billing.woocommerce.configuration.unavailable", { purpose });
    throw new Error("billing_configuration_unavailable");
  }

  logger.info("billing.woocommerce.configuration.selected", {
    purpose,
    providerEnvironment: target.environment,
    providerBaseUrl: target.baseUrl,
    environmentSource: policy
      ? "platform_configuration"
      : "environment_variable",
    configurationVersion: policy?.version ?? null,
    credentialsConfigurationKey: "woocommerce.billing",
  });
  const credentials = await reader.requireWooBillingCredentials();
  return { ...target, ...credentials };
}
