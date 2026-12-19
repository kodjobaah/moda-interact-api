import type { IncomingMessage, ServerResponse } from "node:http";
import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import type { WooInstallationAuthenticator } from "../../auth/woo-installation/authenticator.js";
import { WooUnauthenticatedError } from "../../auth/woo-installation/authenticator.js";
import { sendNoStoreJson } from "../../http/response.js";
import type { ApiRouteHandler } from "../../http/route-handler.js";
import {
  readWooRestoreBillingPhoneRequest,
  readWooRestoreResolveRequest,
  WOO_RESTORE_BILLING_PHONE_PATH,
  WOO_RESTORE_BILLING_PHONE_VERSION,
  WOO_RESTORE_RESOLVE_PATH,
  WooRestoreResolveRequestError,
} from "./contract.js";
import type { WooRecoveryRestoreService } from "./service.js";

export function createWooRecoveryRestoreRoute(options: {
  authenticator: Pick<WooInstallationAuthenticator, "authenticate">;
  service: Pick<WooRecoveryRestoreService, "resolve" | "resolveBillingPhone">;
  logger: StructuredLogger;
}): ApiRouteHandler {
  return {
    async handle(
      request: IncomingMessage,
      response: ServerResponse,
    ): Promise<boolean> {
      const url = new URL(request.url ?? "/", "http://localhost");
      const billingPhoneRequest =
        url.pathname === WOO_RESTORE_BILLING_PHONE_PATH;
      if (
        (!billingPhoneRequest && url.pathname !== WOO_RESTORE_RESOLVE_PATH) ||
        request.method !== "POST"
      )
        return false;
      let submittedToken: string | undefined;
      try {
        const principal = await options.authenticator.authenticate(request);
        if (url.search) throw new WooRestoreResolveRequestError();
        if (billingPhoneRequest) {
          const payload = await readWooRestoreBillingPhoneRequest(request);
          const phone = await options.service.resolveBillingPhone(
            principal,
            payload,
          );
          options.logger.info("woocommerce.recovery_restore.billing_phone", {
            shopId: principal.shopId,
            outcome: phone ? "available" : "unavailable",
          });
          if (phone) {
            sendNoStoreJson(response, 200, {
              schemaVersion: WOO_RESTORE_BILLING_PHONE_VERSION,
              billingPhone: phone,
            });
          } else {
            sendNoStoreJson(response, 404, { error: "restore_unavailable" });
          }
          return true;
        }
        const payload = await readWooRestoreResolveRequest(request);
        submittedToken = payload.token;
        // A replay-capable client checks Woo's orders before rebuilding the basket.
        const result = await options.service.resolve(
          principal,
          payload,
          request.headers["x-moda-allow-resumed-restore"] === "1",
        );
        if (!result) {
          options.logger.info("woocommerce.recovery_restore.resolve.denied", {
            shopId: principal.shopId,
            recoveryId: payload.recoveryId,
            outcome: "unavailable",
          });
          sendNoStoreJson(response, 404, { error: "restore_unavailable" });
          return true;
        }
        options.logger.info("woocommerce.recovery_restore.resolve.eligible", {
          shopId: principal.shopId,
          recoveryId: payload.recoveryId,
          outcome: "eligible",
          checkoutAlreadyResumed: result.checkoutAlreadyResumed === true,
        });
        const { initialMessageSent, checkoutAlreadyResumed, ...restore } =
          result;
        response.setHeader(
          "x-moda-recovery-message-sent",
          initialMessageSent ? "1" : "0",
        );
        if (checkoutAlreadyResumed === true) {
          response.setHeader("x-moda-recovery-already-resumed", "1");
        }
        sendNoStoreJson(response, 200, restore);
      } catch (error) {
        if (error instanceof WooUnauthenticatedError) {
          sendNoStoreJson(response, 401, { error: "unauthorized" });
        } else if (error instanceof WooRestoreResolveRequestError) {
          sendNoStoreJson(response, 400, { error: "invalid_request" });
        } else if (billingPhoneRequest) {
          options.logger.error(
            "woocommerce.recovery_restore.billing_phone.unavailable",
            { reason: "dependency_unavailable" },
          );
          sendNoStoreJson(response, 503, { error: "restore_unavailable" });
        } else {
          options.logger.error(
            "woocommerce.recovery_restore.resolve.unavailable",
            {
              reason: "dependency_unavailable",
              error: safeErrorDetails(error, submittedToken),
            },
          );
          sendNoStoreJson(response, 503, { error: "restore_unavailable" });
        }
      }
      return true;
    },
  };
}

function safeErrorDetails(
  error: unknown,
  submittedToken: string | undefined,
  depth = 0,
) {
  if (!(error instanceof Error)) {
    return {
      name: typeof error,
      message: "[REDACTED]",
      redactionApplied: true,
      truncated: false,
    };
  }

  const originalMessage = error.message;
  let message = originalMessage;
  if (submittedToken)
    message = message.replaceAll(submittedToken, "[REDACTED]");
  message = message
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[REDACTED_URL]")
    .replace(/\b[\w.+-]+@[\w.-]+\.[A-Z]{2,}\b/gi, "[REDACTED]")
    .replace(/\+?\d(?:[\d ().-]{5,}\d)/g, "[REDACTED]")
    .replace(/\b[A-Z0-9][A-Z0-9_-]{3,}\b/g, "[REDACTED]");
  const truncated = message.length > 1024;
  const details: Record<string, unknown> = {
    name: error.name.slice(0, 128),
    message: truncated ? message.slice(0, 1024) : message,
    redactionApplied: message !== originalMessage,
    truncated,
  };
  const code = (error as Error & { code?: unknown }).code;
  if (typeof code === "string" && /^[A-Z][A-Z0-9]{1,9}$/.test(code))
    details.code = code;
  const meta = (error as Error & { meta?: unknown }).meta;
  if (meta && typeof meta === "object" && !Array.isArray(meta)) {
    const safeMeta: Record<string, string> = {};
    for (const key of [
      "code",
      "constraint",
      "modelName",
      "table",
      "column",
    ] as const) {
      const value = (meta as Record<string, unknown>)[key];
      if (
        typeof value === "string" &&
        /^[A-Za-z_][A-Za-z0-9_.]{0,127}$/.test(value)
      ) {
        safeMeta[key] = value;
      }
    }
    if (Object.keys(safeMeta).length) details.meta = safeMeta;
  }
  if (depth < 2 && error.cause !== undefined) {
    details.cause = safeErrorDetails(error.cause, submittedToken, depth + 1);
  }
  return details;
}
