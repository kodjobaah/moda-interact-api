import type { IncomingMessage, ServerResponse } from "node:http";
import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import {
  WooUnauthenticatedError,
  type WooInstallationAuthenticator,
} from "../../auth/woo-installation/authenticator.js";
import { sendNoStoreJson } from "../../http/response.js";
import { requiresMerchantTranslation } from "@modainteract/moda-interact-shared/merchant-communications";
import {
  normalizeTranslationLanguage,
  readTranslationInput,
} from "../conversations/messages/translation.js";
import {
  SUPPORT_PATH,
  SUPPORT_READ_PATH,
  SUPPORT_TRANSLATION_PATH,
  SUPPORT_ARCHIVE_PATH,
  SupportConflictError,
  SupportIntegrityError,
  SupportNotFoundError,
  SupportRequestError,
  SupportUnavailableError,
  parseSupportQuery,
  validSupportMessageId,
  validSupportPage,
  validComposeResponse,
  validReadResponse,
} from "./contract.js";
import { hasRequestBody, readSupportCompose } from "./request.js";
import type { MerchantSupportReadService } from "./read.service.js";
import type { MerchantSupportCommandService } from "./commands.service.js";

/** Woo installation bearer only. WordPress owns browser admin authentication. */
export function createMerchantSupportRoutes(options: {
  authenticator: WooInstallationAuthenticator;
  read: MerchantSupportReadService;
  commands: MerchantSupportCommandService;
  logger: StructuredLogger;
  translate?: (
    source: { kind: "support"; id: string },
    input: { text: string; targetLanguage: string },
  ) => Promise<{ text: string; translated: boolean }>;
  now?: () => number;
}) {
  const { authenticator, read, commands, logger, now = Date.now } = options;
  return {
    async handle(
      request: IncomingMessage,
      response: ServerResponse,
    ): Promise<boolean> {
      const url = new URL(request.url ?? "/", "http://localhost");
      const isMessages = url.pathname === SUPPORT_PATH,
        match = SUPPORT_READ_PATH.exec(url.pathname);
      const translation = SUPPORT_TRANSLATION_PATH.exec(url.pathname);
      const operation =
        isMessages && request.method === "GET"
          ? "list"
          : isMessages && request.method === "POST"
            ? "compose"
            : translation && request.method === "POST"
              ? "translate"
              : match && request.method === "POST"
                ? "mark_read"
                : url.pathname === SUPPORT_ARCHIVE_PATH &&
                    request.method === "POST"
                  ? "archive"
                  : null;
      if (!operation) return false;
      const started = now();
      try {
        // Only Support can read for a SUSPENDED Shop. Revocation and uninstallation remain denied.
        const principal = await authenticator.authenticate(request, {
          allowSuspendedShop: true,
        });
        if (
          (request.url?.length ?? 0) > 2048 ||
          (operation !== "list" &&
            operation !== "translate" &&
            url.search !== "") ||
          (operation !== "compose" && hasRequestBody(request))
        )
          throw new SupportRequestError(400, "invalid_request");
        if (operation === "list") {
          const result = await read.read(
            principal,
            parseSupportQuery(url.searchParams),
          );
          if (!validSupportPage(result)) throw new SupportIntegrityError();
          logger.info("merchant.support.read", {
            shopId: principal.shopId,
            page: result.page,
            pageSize: result.pageSize,
            count: result.items.length,
            durationMs: Math.max(0, now() - started),
          });
          sendNoStoreJson(response, 200, result);
        } else if (operation === "compose") {
          const body = await readSupportCompose(request);
          const outcome = await commands.compose(principal, body);
          if (!validComposeResponse(outcome.response))
            throw new SupportIntegrityError();
          logger.info("merchant.support.compose", {
            shopId: principal.shopId,
            messageId: outcome.response.messageId,
            replay: !outcome.created,
            durationMs: Math.max(0, now() - started),
          });
          sendNoStoreJson(
            response,
            outcome.created ? 201 : 200,
            outcome.response,
          );
        } else if (operation === "archive") {
          const archived = await commands.archiveReadUpdates(principal);
          if (!Number.isSafeInteger(archived) || archived < 0)
            throw new SupportIntegrityError();
          logger.info("merchant.support.archive_read_updates", {
            shopId: principal.shopId,
            archived,
          });
          sendNoStoreJson(response, 200, { schemaVersion: 1, archived });
        } else if (operation === "translate") {
          const messageId = translation![1]!;
          const targetLanguage = normalizeTranslationLanguage(
            url.searchParams.get("targetLanguage"),
          );
          if (
            !validSupportMessageId(messageId) ||
            !targetLanguage ||
            [...url.searchParams.keys()].length !== 1
          )
            throw new SupportRequestError(400, "invalid_request");
          const row = await read.readTranslationSource(
            principal,
            messageId,
            targetLanguage,
          );
          const body = readTranslationInput({
            text: row.originalBody,
            targetLanguage,
          });
          const result = row.translatedBody?.trim()
            ? { text: row.translatedBody, translated: true }
            : body &&
                requiresMerchantTranslation(
                  row.sourceLanguageTag,
                  targetLanguage,
                )
              ? await options.translate?.(
                  { kind: "support", id: messageId },
                  body,
                )
              : null;
          sendNoStoreJson(response, 200, {
            schemaVersion: 1,
            messageId,
            translated: result?.translated === true,
            text: result?.translated ? result.text : "",
          });
        } else {
          const messageId = match?.[1] ?? "";
          if (!validSupportMessageId(messageId))
            throw new SupportRequestError(400, "invalid_request");
          const result = await commands.markRead(principal, messageId);
          if (!validReadResponse(result) || result.messageId !== messageId)
            throw new SupportIntegrityError();
          logger.info("merchant.support.mark_read", {
            shopId: principal.shopId,
            messageId,
          });
          sendNoStoreJson(response, 200, result);
        }
      } catch (error) {
        if (error instanceof WooUnauthenticatedError)
          sendNoStoreJson(response, 401, { error: "unauthorized" });
        else if (error instanceof SupportRequestError)
          sendNoStoreJson(response, error.status, { error: error.code });
        else if (error instanceof SupportNotFoundError)
          sendNoStoreJson(response, 404, { error: "not_found" });
        else if (error instanceof SupportUnavailableError) {
          logger.warn("merchant.support.denied", {
            operation,
            reason: "support_unavailable",
            errorName: error instanceof Error ? error.name : typeof error,
            errorMessage:
              error instanceof Error ? error.message : String(error),
            errorStack: error instanceof Error ? error.stack : undefined,
            errorCause: error instanceof Error ? error.cause : undefined,
          });
          sendNoStoreJson(response, 403, { error: "support_unavailable" });
        } else if (error instanceof SupportConflictError) {
          logger.warn("merchant.support.conflict", {
            operation,
            reason: "idempotency_conflict",
            errorName: error instanceof Error ? error.name : typeof error,
            errorMessage:
              error instanceof Error ? error.message : String(error),
            errorStack: error instanceof Error ? error.stack : undefined,
            errorCause: error instanceof Error ? error.cause : undefined,
          });
          sendNoStoreJson(response, 409, { error: "idempotency_conflict" });
        } else {
          try {
            logger.error("merchant.support.failed", {
              operation,
              reason:
                error instanceof SupportIntegrityError
                  ? "integrity"
                  : "internal",
              error,
            });
          } catch {
            /* Diagnostic failures must not prevent the error response. */
          }
          sendNoStoreJson(response, 500, { error: "internal_error" });
        }
      }
      return true;
    },
  };
}
