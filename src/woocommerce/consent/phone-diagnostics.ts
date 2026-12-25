import type { WooConsentDecision, WooConsentResult } from "./contract.js";
import type { WooConsentStatusResult } from "../consent-status/contract.js";

type WooConsentPhoneDiagnostic = { canonicalPhone: string } & (
  | {
      stage: "checkout_observation";
      checkoutKey: string;
      requestId: string;
      occurredAt: string;
      checked: boolean;
      explicitUncheck: boolean;
    }
  | {
      stage: "consent_write";
      occurredAt: string;
      decision: WooConsentDecision;
      outcome: WooConsentResult["status"];
      continued: boolean;
    }
  | {
      stage: "consent_status";
      outcome: WooConsentStatusResult["state"];
    }
);

export type WooConsentPhoneDiagnostics = (
  shopId: string,
  diagnostic: WooConsentPhoneDiagnostic,
) => void;

/** Send opt-in test-shop diagnostics to service stdout, outside shared log exports. */
export function createWooConsentPhoneDiagnostics(
  diagnosticShopId: string | undefined,
  environment: string,
  emit: (line: string) => void = (line) => console.info(line),
): WooConsentPhoneDiagnostics {
  return (shopId, { canonicalPhone, ...diagnostic }) => {
    if (!diagnosticShopId || shopId !== diagnosticShopId) return;
    try {
      emit(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level: "info",
          event: "woocommerce.consent.phone_diagnostic",
          "service.namespace": "moda-interact",
          "service.name": "moda-interact-api",
          "deployment.environment.name": environment,
          data: { shopId, phone: `+${canonicalPhone}`, ...diagnostic },
        }),
      );
    } catch {
      // Diagnostic output must never affect consent processing.
    }
  };
}
