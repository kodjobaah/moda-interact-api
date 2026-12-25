import type { IncomingMessage, ServerResponse } from "node:http";
import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import type { WooInstallationAuthenticator } from "../../auth/woo-installation/authenticator.js";
import { WooUnauthenticatedError } from "../../auth/woo-installation/authenticator.js";
import { sendNoStoreJson } from "../../http/response.js";
import { WooConsentHttpError, WOO_CONSENT_PATH } from "./contract.js";
import { readWooConsentRequest } from "./request.js";
import type { WooConsentService } from "./service.js";
import type { WooConsentPhoneDiagnostics } from "./phone-diagnostics.js";
import {
  WOO_CHECKOUT_CHOICE_VERSION,
  type RecordWooCheckoutChoice,
} from "./checkout-choice.js";

export function createWooConsentRoute(options: {
  authenticator: Pick<WooInstallationAuthenticator, "authenticate">;
  service: Pick<WooConsentService, "record">;
  recordCheckoutChoice?: RecordWooCheckoutChoice;
  phoneDiagnostics?: WooConsentPhoneDiagnostics;
  logger: StructuredLogger;
}) {
  return {
    async handle(
      request: IncomingMessage,
      response: ServerResponse,
    ): Promise<boolean> {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (url.pathname !== WOO_CONSENT_PATH || request.method !== "POST")
        return false;
      try {
        const principal = await options.authenticator.authenticate(request);
        if (url.search) throw new WooConsentHttpError(400, "invalid_request");
        const event = await readWooConsentRequest(request);
        if (event.schemaVersion === WOO_CHECKOUT_CHOICE_VERSION) {
          if (!options.recordCheckoutChoice) {
            throw new WooConsentHttpError(503, "checkout_consent_unavailable");
          }
          await options.recordCheckoutChoice(principal.shopId, event);
          options.logger.info("woocommerce.checkout_consent.recorded", {
            shopId: principal.shopId,
            checked: event.checked,
            explicitUncheck: event.explicitUncheck,
          });
          options.phoneDiagnostics?.(principal.shopId, {
            stage: "checkout_observation",
            canonicalPhone: event.canonicalPhone,
            checkoutKey: event.checkoutKey,
            requestId: event.requestId,
            occurredAt: event.occurredAt,
            checked: event.checked,
            explicitUncheck: event.explicitUncheck,
          });
          sendNoStoreJson(response, 200, {
            schemaVersion: event.schemaVersion,
            status: "recorded",
          });
          return true;
        }
        const result = await options.service.record(principal, event);
        options.logger.info("woocommerce.consent.recorded", {
          shopId: principal.shopId,
          outcome: result.status,
          decision: result.decision,
        });
        options.phoneDiagnostics?.(principal.shopId, {
          stage: "consent_write",
          canonicalPhone: event.canonicalPhone,
          occurredAt: event.occurredAt,
          decision: result.decision,
          outcome: result.status,
          continued: event.continuedFromEventId !== undefined,
        });
        // Only the completed PostgreSQL commit is acknowledged; never a queue receipt.
        sendNoStoreJson(response, 200, result);
      } catch (error) {
        if (error instanceof WooUnauthenticatedError) {
          sendNoStoreJson(response, 401, { error: "unauthorized" });
        } else if (error instanceof WooConsentHttpError) {
          options.logger.warn("woocommerce.consent.rejected", {
            reason: error.code,
            errorName: error instanceof Error ? error.name : typeof error,
            errorMessage:
              error instanceof Error ? error.message : String(error),
            errorStack: error instanceof Error ? error.stack : undefined,
            errorCause: error instanceof Error ? error.cause : undefined,
          });
          sendNoStoreJson(response, error.status, { error: error.code });
        } else {
          // Log the underlying error for diagnosis; the client response remains generic.
          options.logger.warn("woocommerce.consent.unavailable", {
            reason: "database_unavailable",
            errorName: error instanceof Error ? error.name : typeof error,
            errorMessage:
              error instanceof Error ? error.message : String(error),
            errorStack: error instanceof Error ? error.stack : undefined,
            errorCause: error instanceof Error ? error.cause : undefined,
          });
          sendNoStoreJson(response, 503, { error: "consent_unavailable" });
        }
      }
      return true;
    },
  };
}
