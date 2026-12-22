import { createHmac, timingSafeEqual } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import type { ApiRouteHandler } from "../../http/route-handler.js";
import { decodeStrictJsonBody, readBoundedBody } from "../../http/body.js";
import {
  HttpFailure,
  sendError,
  singleHeader,
} from "../commands/command-http.js";
import { WooBillingWebhookReceiptService } from "../../woocommerce/billing/webhooks/webhook-receipt.service.js";
import {
  StripeBillingClient,
  stripeObject,
  type StripeBillingConfig,
} from "./client.js";
import { StripeBillingEvidence, type StripeEvent } from "./webhook-evidence.js";

export const STRIPE_WEBHOOK_PATH = "/v1/billing/webhooks/stripe";
const MAX_BODY_BYTES = 262144;

export function createStripeBillingWebhookRoute({
  prisma,
  resolveConfiguration,
  logger,
}: {
  prisma: PrismaClient;
  resolveConfiguration: () => Promise<StripeBillingConfig>;
  logger: Pick<StructuredLogger, "info" | "warn">;
}): ApiRouteHandler {
  const receipts = new WooBillingWebhookReceiptService(
    prisma.wooCommerceBillingWebhookReceipt,
  );
  return {
    async handle(request, response) {
      if (request.method !== "POST" || request.url !== STRIPE_WEBHOOK_PATH)
        return false;
      try {
        const signature = singleHeader(request, "stripe-signature");
        if (signature.count !== 1 || !signature.value)
          throw new HttpFailure(401, "invalid_webhook_signature");
        if (Number(request.headers["content-length"]) > MAX_BODY_BYTES)
          throw new HttpFailure(413, "request_too_large");
        const rawBody = await readBoundedBody(
          request,
          MAX_BODY_BYTES,
          (reason) =>
            reason === "oversized"
              ? new HttpFailure(413, "request_too_large")
              : new HttpFailure(400, "invalid_webhook_payload"),
        );
        const config = await resolveConfiguration();
        if (
          !verifyStripeSignature(rawBody, signature.value, config.webhookSecret)
        )
          throw new HttpFailure(401, "invalid_webhook_signature");
        const event = parseStripeEvent(rawBody);
        const stripe = new StripeBillingClient(config);
        if (event.liveMode !== stripe.liveMode)
          throw new HttpFailure(400, "invalid_webhook_mode");
        const receipt = await new StripeBillingEvidence(
          prisma,
          stripe,
        ).normalize(event);
        if (receipt) {
          const persisted = await receipts.persist({
            ...receipt,
            rawBody: Buffer.from(`stripe:${event.id}`),
          });
          logger.info("billing.stripe_webhook.accepted", {
            type: event.type,
            receiptId: persisted.receiptId,
            duplicate: persisted.duplicate,
          });
        }
        response.writeHead(204, { "cache-control": "no-store" });
        response.end();
      } catch (error) {
        if (error instanceof HttpFailure) {
          sendError(response, error.statusCode, error.code);
        } else {
          logger.warn("billing.stripe_webhook.retry", {
            errorName: error instanceof Error ? error.name : typeof error,
            reason: error instanceof Error ? error.message : "receipt_failed",
          });
          sendError(response, 503, "webhook_acceptance_unavailable");
        }
      }
      return true;
    },
  };
}

export function verifyStripeSignature(
  body: Buffer,
  header: string,
  secret: string,
  now = Date.now(),
): boolean {
  const entries = header.split(",").map((entry) => entry.trim());
  const timestamps = entries.filter((entry) => entry.startsWith("t="));
  const timestamp = timestamps[0]?.slice(2);
  if (
    timestamps.length !== 1 ||
    !timestamp ||
    !/^\d{1,12}$/.test(timestamp) ||
    Math.abs(now / 1000 - Number(timestamp)) > 300
  )
    return false;
  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.`)
    .update(body)
    .digest();
  return entries.some(
    (entry) =>
      /^v1=[a-fA-F0-9]{64}$/.test(entry) &&
      timingSafeEqual(expected, Buffer.from(entry.slice(3), "hex")),
  );
}

function parseStripeEvent(body: Buffer): StripeEvent {
  try {
    const event = stripeObject(decodeStrictJsonBody(body));
    if (
      typeof event.id !== "string" ||
      !/^evt_[A-Za-z0-9]+$/.test(event.id) ||
      typeof event.type !== "string" ||
      typeof event.livemode !== "boolean" ||
      typeof event.created !== "number" ||
      !Number.isSafeInteger(event.created) ||
      event.created <= 0
    )
      throw new Error("invalid_event");
    const data = stripeObject(event.data);
    return {
      id: event.id,
      type: event.type,
      liveMode: event.livemode,
      date: new Date(event.created * 1000),
      object: stripeObject(data.object),
      ...(data.previous_attributes
        ? { previousAttributes: stripeObject(data.previous_attributes) }
        : {}),
    };
  } catch {
    throw new HttpFailure(400, "invalid_webhook_payload");
  }
}
