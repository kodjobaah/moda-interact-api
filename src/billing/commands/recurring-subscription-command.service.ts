import { type PrismaClient } from "@prisma/client";
import type { WooInstallationPrincipal } from "../../auth/woo-installation/principal.js";
import { InitialWooFreeActivationService } from "../../woocommerce/billing/initial-free-activation.service.js";
import {
  WooBillingClient,
  type WooSubscriptionRequest,
} from "../../woocommerce/billing/woo-billing-client.js";
import type { WooBillingConfig } from "../../woocommerce/billing/woo-billing-config.js";
import type { BillingOperation } from "@prisma/client";
import {
  createWooReturnUrl,
  formatUsdMinorUnits,
  type RecurringOperationKind,
} from "./recurring-command-primitives.js";
import {
  RecurringIntentPersistence,
  type MaterializedPlanResolver,
} from "./recurring-intent.js";
import {
  RecurringOutcomePersistence,
  type RecurringCommandResponse,
} from "./recurring-outcome.js";

// Preserve existing public imports for API routes and other consumers.
import { RecurringBillingCommandError } from "./recurring-command-error.js";
export { RecurringBillingCommandError } from "./recurring-command-error.js";
export type { RecurringCommandResponse } from "./recurring-outcome.js";

type BillingDatabase = Pick<PrismaClient, "$transaction">;
type ProviderClient = {
  createSubscription(
    body: WooSubscriptionRequest,
    operation: BillingOperation,
  ): Promise<unknown>;
  switchSubscription(
    reference: string,
    body: WooSubscriptionRequest,
    operation: BillingOperation,
  ): Promise<unknown>;
  cancelSubscription(
    reference: string,
    operation: BillingOperation,
  ): Promise<void>;
};
type ConfiguredProvider = ProviderClient &
  Partial<Pick<WooBillingClient, "environment" | "confirmationOrigin">> & {
    switchConfirmationOrigin?: string;
  };
type ProviderSource =
  | ConfiguredProvider
  | ((
      principal: WooInstallationPrincipal,
      kind: RecurringOperationKind,
    ) => Promise<ConfiguredProvider>);

export class RecurringSubscriptionCommandService {
  private readonly intentPersistence: RecurringIntentPersistence;

  constructor(
    private readonly database: BillingDatabase,
    private readonly provider: ProviderSource,
    private readonly providerEnvironment?: WooBillingConfig["environment"],
    planResolver: MaterializedPlanResolver = new InitialWooFreeActivationService(),
  ) {
    this.intentPersistence = new RecurringIntentPersistence(
      database,
      planResolver,
    );
  }

  async create(
    principal: WooInstallationPrincipal,
    requestKey: string,
    merchantPricingPlanId: string,
  ): Promise<RecurringCommandResponse> {
    return this.execute(
      principal,
      "SUBSCRIPTION_CREATE",
      requestKey,
      merchantPricingPlanId,
    );
  }

  async switchPlan(
    principal: WooInstallationPrincipal,
    requestKey: string,
    merchantPricingPlanId: string,
  ): Promise<RecurringCommandResponse> {
    return this.execute(
      principal,
      "PLAN_SWITCH",
      requestKey,
      merchantPricingPlanId,
    );
  }

  async cancel(
    principal: WooInstallationPrincipal,
    requestKey: string,
  ): Promise<RecurringCommandResponse> {
    return this.execute(principal, "CANCEL", requestKey);
  }

  private async execute(
    principal: WooInstallationPrincipal,
    kind: RecurringOperationKind,
    requestKey: string,
    merchantPricingPlanId?: string,
  ): Promise<RecurringCommandResponse> {
    let provider: ConfiguredProvider;
    let environment: WooBillingConfig["environment"];
    try {
      provider =
        typeof this.provider === "function"
          ? await this.provider(principal, kind)
          : this.provider;
      const selectedEnvironment =
        provider.environment ?? this.providerEnvironment;
      if (!selectedEnvironment)
        throw new Error("billing_configuration_unavailable");
      environment = selectedEnvironment;
    } catch (cause) {
      // Failure occurs before an intent is persisted or any provider request is made.
      throw new RecurringBillingCommandError(
        503,
        "billing_provider_unavailable",
        undefined,
        undefined,
        { cause },
      );
    }
    const outcomePersistence = new RecurringOutcomePersistence(
      this.database,
      environment,
      kind === "PLAN_SWITCH"
        ? (provider.switchConfirmationOrigin ?? provider.confirmationOrigin)
        : provider.confirmationOrigin,
    );
    const intent = await this.intentPersistence.persistIntent(
      principal,
      kind,
      requestKey,
      merchantPricingPlanId,
    );
    if (intent.replay)
      return outcomePersistence.replayOperation(intent.operation);

    if (kind === "CANCEL") {
      try {
        await provider.cancelSubscription(
          intent.operation.providerReference!,
          intent.operation,
        );
      } catch (error) {
        return outcomePersistence.failProviderOperation(
          intent.operation.id,
          error,
        );
      }
      return outcomePersistence.confirmCancellation(intent.operation.id);
    }

    let evidence: { id: string; confirmationUrl: string };
    try {
      const body: WooSubscriptionRequest = {
        name: intent.targetPlan!.displayName,
        price: formatUsdMinorUnits(intent.operation.quotedAmountMinor!),
        billing_period: "month",
        billing_interval: 1,
        return_url: createWooReturnUrl(
          intent.canonicalSiteUrl,
          intent.operation.id,
        ),
      };
      const response =
        kind === "SUBSCRIPTION_CREATE"
          ? await provider.createSubscription(body, intent.operation)
          : await provider.switchSubscription(
              intent.operation.providerReference!,
              body,
              intent.operation,
            );
      evidence = outcomePersistence.validateSubscriptionEvidence(
        response,
        kind,
        intent.operation.providerReference,
        kind === "PLAN_SWITCH" && provider.switchConfirmationOrigin
          ? body.return_url
          : undefined,
      );
    } catch (error) {
      return outcomePersistence.failProviderOperation(
        intent.operation.id,
        error,
      );
    }
    return outcomePersistence.confirmSubscription(intent.operation, evidence);
  }
}
