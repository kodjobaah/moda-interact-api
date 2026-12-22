import { type BillingOperation, type PrismaClient } from "@prisma/client";
import type { WooInstallationPrincipal } from "../../auth/woo-installation/principal.js";
import {
  WooBillingClient,
  type WooChargeRequest,
} from "../../woocommerce/billing/woo-billing-client.js";
import type { WooBillingConfig } from "../../woocommerce/billing/woo-billing-config.js";
import { RecoveryCreditIntentPersistence } from "./recovery-credit-intent.js";
import {
  RecoveryCreditOutcomePersistence,
  operationResponse,
  replayOperation,
} from "./recovery-credit-outcome.js";
import {
  createWooReturnUrl,
  formatUsdMinorUnits,
} from "./recurring-command-primitives.js";

export type RecoveryCreditPurchaseCommandResponse = {
  schemaVersion: 1;
  purchaseId: string;
  operationId: string;
  state: "AWAITING_CONFIRMATION" | "CONFIRMED";
  confirmationUrl: string;
};

import { RecoveryCreditPurchaseCommandError } from "./recovery-credit-command-error.js";
export { RecoveryCreditPurchaseCommandError } from "./recovery-credit-command-error.js";

type BillingDatabase = Pick<PrismaClient, "$transaction">;
type ProviderClient = {
  createCharge(
    body: WooChargeRequest,
    operation: BillingOperation,
  ): Promise<unknown>;
};
type ConfiguredProvider = ProviderClient &
  Partial<Pick<WooBillingClient, "environment" | "confirmationOrigin">> & {
    validateChargeId?: (id: string) => boolean;
  };
type ProviderSource =
  | ConfiguredProvider
  | ((principal: WooInstallationPrincipal) => Promise<ConfiguredProvider>);

export class RecoveryCreditPurchaseCommandService {
  constructor(
    private readonly database: BillingDatabase,
    private readonly provider: ProviderSource,
    private readonly providerEnvironment?: WooBillingConfig["environment"],
  ) {
    this.intentPersistence = new RecoveryCreditIntentPersistence(database);
  }

  private readonly intentPersistence: RecoveryCreditIntentPersistence;

  async initiate(
    principal: WooInstallationPrincipal,
    requestKey: string,
    merchantPricingUsageEventId: string,
  ): Promise<RecoveryCreditPurchaseCommandResponse> {
    let provider: ConfiguredProvider;
    let environment: WooBillingConfig["environment"];
    try {
      provider =
        typeof this.provider === "function"
          ? await this.provider(principal)
          : this.provider;
      const selectedEnvironment =
        provider.environment ?? this.providerEnvironment;
      if (!selectedEnvironment)
        throw new Error("billing_configuration_unavailable");
      environment = selectedEnvironment;
    } catch (cause) {
      // No purchase or provider-operation row may be created without credentials.
      throw new RecoveryCreditPurchaseCommandError(
        503,
        "billing_provider_unavailable",
        undefined,
        undefined,
        undefined,
        { cause },
      );
    }
    const outcomePersistence = new RecoveryCreditOutcomePersistence(
      this.database,
      environment,
      provider.confirmationOrigin,
      provider.validateChargeId,
    );
    const intent = await this.intentPersistence.persistIntent(
      principal,
      requestKey,
      merchantPricingUsageEventId,
    );
    if (intent.replay) return replayOperation(intent.operation);

    const operation = intent.operation;
    let evidence: { id: string; confirmationUrl: string };
    try {
      const body: WooChargeRequest = {
        name: intent.bundleLabel,
        price: formatUsdMinorUnits(operation.quotedAmountMinor!),
        return_url: createWooReturnUrl(intent.canonicalSiteUrl, operation.id),
      };
      evidence = outcomePersistence.validateChargeResponse(
        await provider.createCharge(body, operation),
      );
    } catch (error) {
      const outcome = await outcomePersistence.failProviderOperation(
        operation,
        error,
      );
      return operationResponse(outcome);
    }

    return operationResponse(
      await outcomePersistence.confirmProviderOperation(operation, evidence),
    );
  }
}
