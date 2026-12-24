import type { PrismaClient } from "@prisma/client";
import type { ApiRouteHandler } from "../../http/route-handler.js";
import {
  WooUnauthenticatedError,
  type WooInstallationAuthenticator,
} from "../../auth/woo-installation/authenticator.js";
import type { WooInstallationPrincipal } from "../../auth/woo-installation/principal.js";
import { WooBillingProviderError } from "../../woocommerce/billing/woo-billing-client.js";
import {
  requireCurrentWooMutationPrincipal,
  WooMutationPrincipalConflictError,
} from "../../auth/woo-installation/current-mutation-principal.js";
import {
  HttpFailure,
  parseRecoveryCreditPurchaseRequest,
  sendError,
  sendJson,
} from "../commands/command-http.js";
import {
  isStripeCheckoutId,
  STRIPE_CHECKOUT_ORIGIN,
  stripeOperationId,
  type StripeBillingClient,
} from "./client.js";

const PATH = "/v1/billing/recovery-credit-purchases/checkout";
const CANCELED = "WOO_CHARGE_CANCELED_BEFORE_ACTIVATION";
const PENDING_STATES = ["AWAITING_CONFIRMATION", "OUTCOME_UNKNOWN"] as const;
type StripeCheckout = Pick<
  StripeBillingClient,
  "retrieveCheckout" | "expireCheckout"
>;

export class StripeTopUpCheckoutService {
  constructor(
    private readonly database: Pick<PrismaClient, "$transaction">,
    private readonly resolveStripe: () => Promise<StripeCheckout>,
  ) {}

  async checkout(
    principal: WooInstallationPrincipal,
    purchaseId: string,
    cancel: boolean,
  ) {
    const operation = await this.database.$transaction(async (tx) => {
      await requireCurrentWooMutationPrincipal(tx, principal);
      return tx.billingOperation.findFirst({
        where: {
          shopId: principal.shopId,
          kind: "ONE_TIME_CHARGE",
          recoveryCreditPurchaseId: purchaseId,
          recoveryCreditPurchase: {
            is: { shopId: principal.shopId, provider: "WOOCOMMERCE" },
          },
        },
      });
    });
    const reference = operation?.providerReference;
    if (!operation || !reference || !isStripeCheckoutId(reference))
      throw new HttpFailure(409, "top_up_purchase_unavailable");
    const result = (
      state: "OPEN" | "COMPLETE" | "EXPIRED",
      checkoutUrl: string | null = null,
    ) => ({ schemaVersion: 1, purchaseId, state, checkoutUrl });
    if (operation.state === "CONFIRMED") return result("COMPLETE");
    if (operation.state === "FAILED" && operation.lastErrorCode === CANCELED)
      return result("EXPIRED");
    if (
      operation.state !== "AWAITING_CONFIRMATION" &&
      operation.state !== "OUTCOME_UNKNOWN"
    )
      throw new HttpFailure(409, "top_up_purchase_unavailable");

    const stripe = await this.resolveStripe();
    let session = await stripe.retrieveCheckout(reference);
    const assertIdentity = (
      session: Awaited<ReturnType<StripeCheckout["retrieveCheckout"]>>,
    ) => {
      if (
        session.id !== reference ||
        session.mode !== "payment" ||
        session.client_reference_id !== operation.id ||
        stripeOperationId(session.metadata) !== operation.id ||
        !Number.isSafeInteger(session.amount_total) ||
        typeof session.currency !== "string" ||
        session.amount_total !== operation.quotedAmountMinor ||
        session.currency !== operation.quotedCurrency?.toLowerCase()
      )
        throw new HttpFailure(502, "billing_provider_outcome_unknown");
    };
    assertIdentity(session);
    if (session.status === "open" && cancel) {
      if (session.payment_status !== "unpaid")
        throw new HttpFailure(502, "billing_provider_outcome_unknown");
      try {
        session = await stripe.expireCheckout(reference, operation.id);
      } catch (error) {
        if (
          !(error instanceof WooBillingProviderError) ||
          error.safeCode !== "STRIPE_HTTP_400"
        )
          throw error;
        // Checkout may have completed or expired while the request was in flight.
        session = await stripe.retrieveCheckout(reference);
      }
      assertIdentity(session);
    }
    if (session.status === "complete") return result("COMPLETE");
    if (session.status === "expired" && session.payment_status === "unpaid") {
      const expired = await this.database.$transaction(async (tx) => {
        await requireCurrentWooMutationPrincipal(tx, principal);
        const updated = await tx.billingOperation.updateMany({
          where: {
            id: operation.id,
            shopId: principal.shopId,
            providerReference: reference,
            recoveryCreditPurchaseId: purchaseId,
            state: { in: [...PENDING_STATES] },
            recoveryCreditPurchase: {
              is: {
                shopId: principal.shopId,
                provider: "WOOCOMMERCE",
                status: "REQUESTED",
                currentAmount: 0,
                reservedAmount: 0,
                providerReference: null,
              },
            },
          },
          // Same terminal outcome as the expiration webhook worker.
          data: { state: "FAILED", lastErrorCode: CANCELED },
        });
        if (updated.count === 1) return true;
        return Boolean(
          await tx.billingOperation.findFirst({
            where: {
              id: operation.id,
              shopId: principal.shopId,
              recoveryCreditPurchaseId: purchaseId,
              providerReference: reference,
              state: "FAILED",
              lastErrorCode: CANCELED,
            },
            select: { id: true },
          }),
        );
      });
      if (!expired) throw new HttpFailure(409, "billing_operation_conflict");
      return result("EXPIRED");
    }
    if (
      !cancel &&
      session.status === "open" &&
      session.payment_status === "unpaid" &&
      typeof session.url === "string"
    ) {
      const url = new URL(session.url);
      if (
        url.origin === STRIPE_CHECKOUT_ORIGIN &&
        !url.username &&
        !url.password
      )
        return result("OPEN", url.href);
    }
    throw new HttpFailure(502, "billing_provider_outcome_unknown");
  }
}

export function createStripeTopUpCheckoutRoute(
  authenticator: WooInstallationAuthenticator,
  service: StripeTopUpCheckoutService,
): ApiRouteHandler {
  return {
    async handle(request, response) {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (
        url.pathname !== PATH ||
        (request.method !== "POST" && request.method !== "DELETE")
      )
        return false;
      try {
        const principal = await authenticator.authenticate(request);
        if (url.search) throw new HttpFailure(400, "invalid_request");
        const purchaseId = await parseRecoveryCreditPurchaseRequest(
          request,
          "purchaseId",
        );
        sendJson(
          response,
          200,
          await service.checkout(
            principal,
            purchaseId,
            request.method === "DELETE",
          ),
        );
      } catch (error) {
        if (
          error instanceof WooUnauthenticatedError ||
          error instanceof WooMutationPrincipalConflictError
        )
          sendError(response, 401, "unauthorized");
        else if (error instanceof HttpFailure)
          sendError(response, error.statusCode, error.code);
        else sendError(response, 502, "billing_provider_outcome_unknown");
      }
      return true;
    },
  };
}
