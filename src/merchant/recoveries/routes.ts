import type { IncomingMessage, ServerResponse } from "node:http";
import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import {
  WooUnauthenticatedError,
  type WooInstallationAuthenticator,
} from "../../auth/woo-installation/authenticator.js";
import { RecoveryListIntegrityError } from "./contract.js";
import { cancellationReasonHeader } from "./cancellation-reason.js";
import { checkoutCyclesHeader } from "./checkout-cycle-list.js";
import { pendingInitialDeliveryHeader } from "./pending-initial-delivery.js";
import { InvalidRecoveryListQuery } from "./query.js";
import { isRecoveryListResponse } from "./schema.js";
import type { MerchantRecoveryListService } from "./list.service.js";

export const MERCHANT_RECOVERIES_ROUTE_PATH = "/v1/merchant/recoveries";

function hasRequestBody(request: IncomingMessage): boolean {
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    const name = request.rawHeaders[index]?.toLowerCase();
    const value = request.rawHeaders[index + 1];
    if (name === "transfer-encoding") return true;
    if (
      name === "content-length" &&
      (value === undefined || !/^0+$/.test(value))
    )
      return true;
  }
  return false;
}

function sendJson(
  response: ServerResponse,
  status: number,
  payload: unknown,
): void {
  if (response.destroyed || response.headersSent) return;
  response.writeHead(status, {
    "cache-control": "private, no-store",
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify(payload));
}

/** Hosted API: authenticated installation only; WordPress REST owns browser access. */
export function createMerchantRecoveriesRoute(options: {
  authenticator: WooInstallationAuthenticator;
  service: MerchantRecoveryListService;
  logger: StructuredLogger;
  now?: () => number;
}) {
  const { authenticator, service, logger, now = Date.now } = options;
  return {
    async handle(
      request: IncomingMessage,
      response: ServerResponse,
    ): Promise<boolean> {
      const url = new URL(request.url ?? "/", "http://localhost");
      const manualApproval = url.pathname === MERCHANT_RECOVERIES_ROUTE_PATH + "/manual-approval";
      if (manualApproval
        ? !["GET", "PUT", "POST"].includes(request.method ?? "")
        : request.method !== "GET" || url.pathname !== MERCHANT_RECOVERIES_ROUTE_PATH)
        return false;
      const startedAt = now();
      try {
        const principal = await authenticator.authenticate(request);
        if (manualApproval) {
          await handleManualApproval(request, response, url, principal.shopId, service);
          return true;
        }
        if ((request.url?.length ?? 0) > 2048 || hasRequestBody(request))
          throw new InvalidRecoveryListQuery();
        const capacity = request.headers?.["x-moda-recovery-capacity"] === "1";
        const cancellation = request.headers?.[cancellationReasonHeader] === "1";
        const initialDeliveries = request.headers?.[pendingInitialDeliveryHeader] === "1";
        const grouped = request.headers?.[checkoutCyclesHeader] === "1";
        const result = await (grouped
          ? service.read(principal, url.searchParams, capacity, cancellation, initialDeliveries, true)
          : initialDeliveries
          ? service.read(principal, url.searchParams, capacity, cancellation, true)
          : cancellation
          ? service.read(principal, url.searchParams, capacity, true)
          : capacity
            ? service.read(principal, url.searchParams, true)
            : service.read(principal, url.searchParams));
        if (!isRecoveryListResponse(result))
          throw new RecoveryListIntegrityError();
        logger.info("merchant.recoveries.list.read", {
          shopId: principal.shopId,
          page: result.page,
          pageSize: result.pageSize,
          count: result.items.length,
          durationMs: Math.max(0, now() - startedAt),
        });
        sendJson(response, 200, result);
      } catch (error) {
        if (error instanceof WooUnauthenticatedError)
          sendJson(response, 401, { error: "unauthorized" });
        else if (error instanceof InvalidRecoveryListQuery)
          sendJson(response, 400, { error: "invalid_request" });
        else if (error instanceof RecoveryListIntegrityError) {
          logger.warn("merchant.recoveries.list.failed", {
            reason: "integrity",
            errorName: error instanceof Error ? error.name : typeof error,
            errorMessage:
              error instanceof Error ? error.message : String(error),
            errorStack: error instanceof Error ? error.stack : undefined,
            errorCause: error instanceof Error ? error.cause : undefined,
          });
          sendJson(response, 409, { error: "recovery_list_integrity_invalid" });
        } else {
          logger.error("merchant.recoveries.list.failed", {
            reason: "internal",
            errorName: error instanceof Error ? error.name : typeof error,
            errorMessage:
              error instanceof Error ? error.message : String(error),
            errorStack: error instanceof Error ? error.stack : undefined,
            errorCause: error instanceof Error ? error.cause : undefined,
          });
          sendJson(response, 500, { error: "internal_error" });
        }
      }
      return true;
    },
  };
}


async function handleManualApproval(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  shopId: string,
  service: MerchantRecoveryListService,
) {
  if (request.method === "GET") {
    const page = url.searchParams.get("page") ?? "1";
    if (hasRequestBody(request) || !/^[1-9][0-9]{0,3}$/.test(page) ||
        [...url.searchParams].length > 1 ||
        [...url.searchParams.keys()].some((key) => key !== "page")) {
      throw new InvalidRecoveryListQuery();
    }
    const result = await service.manualApprovals(
      shopId,
      Number(page),
      request.headers["x-moda-recovery-approval-customer"] === "1",
      request.headers["x-moda-recovery-approval-phone"] === "1",
      ...(request.headers[checkoutCyclesHeader] === "1" ? [true] as const : [] as const),
    );
    sendJson(response, result ? 200 : 409, result ?? { error: "shop_unavailable" });
    return;
  }
  if (url.search) throw new InvalidRecoveryListQuery();
  let raw = "";
  for await (const chunk of request) {
    raw += String(chunk);
    if (Buffer.byteLength(raw) > 4096) throw new InvalidRecoveryListQuery();
  }
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw new InvalidRecoveryListQuery();
  }
  if (!payload || typeof payload !== "object" || Object.keys(payload).length !== 1)
    throw new InvalidRecoveryListQuery();
  if (request.method === "PUT" && "enabled" in payload && typeof payload.enabled === "boolean") {
    const updated = await service.updateManualApprovalMode(shopId, payload.enabled);
    sendJson(response, updated ? 200 : 409, updated ? { updated } : { error: "shop_unavailable" });
    return;
  }
  if (request.method === "POST" && "recoveryIds" in payload &&
      Array.isArray(payload.recoveryIds) && payload.recoveryIds.length > 0 && payload.recoveryIds.length <= 25 &&
      payload.recoveryIds.every((id: unknown) => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id))) {
    const approved = await service.approveRecovery(shopId, payload.recoveryIds);
    sendJson(response, approved ? 202 : 409, approved ? { approved } : { error: "recovery_unavailable" });
    return;
  }
  throw new InvalidRecoveryListQuery();
}
