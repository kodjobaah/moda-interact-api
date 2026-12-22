# Moda Interact API

Backend-only Node.js service for bounded HTTP health checks, WooCommerce installation connection and authentication.

## Requirements

- Node.js `24.19.0` and npm `11.17.0`.
- PostgreSQL reachable through `DATABASE_URL` for readiness to report healthy.
- The canonical database schema is provided by the `database/` Git submodule.

## Local Development

Initialize nested repositories and install locked dependencies:

```sh
git submodule update --init --recursive
npm ci
npm run prisma:generate
```

Set `DATABASE_URL` to a PostgreSQL connection string. `PORT` is optional and
defaults to `3000`; the server binds to `0.0.0.0`.

```sh
npm run dev
npm run build
npm run start
npm run typecheck
npm run lint
npm test
```

The service exposes `GET /health/live` independently of PostgreSQL and
`GET /health/ready` with a bounded Prisma connectivity probe. WooCommerce
installation routes are documented in
[`openapi/woocommerce-installation-v1.yaml`](openapi/woocommerce-installation-v1.yaml).
The authenticated `GET /v1/merchant/bootstrap` read model is documented in
[`openapi/merchant-bootstrap-v1.yaml`](openapi/merchant-bootstrap-v1.yaml). It
returns shared Shop onboarding and international context plus bounded active
and pending Commerce category identities. It is read-only, performs no
ShopSettings fallback or profile creation, and is intended for the plugin's
server-side PHP client rather than browser JavaScript.
Startup and shutdown logs use the canonical Shared structured logger; health
responses do not include configuration or database error details.

The HTTP stack is Node.js's built-in `node:http`; the service does not own
database migrations. `MODA_WOOCOMMERCE_CONNECTION_MODE` defaults to `public`.
Set it to `local-development` only for local testing; startup rejects that mode
under `NODE_ENV=production`.

### Local WooCommerce Connection Testing

No public or paid WordPress host is needed. Run a local WordPress/WooCommerce
installation with the Moda connection challenge callback available at
`/wp-json/moda-interact/v1/connection/challenge`. The callback accepts
`attempt_id` and `nonce`, then returns their values and the base64url
HMAC-SHA256 proof defined in the OpenAPI contract. Keep the bootstrap secret in
PHP/server-side state; never expose it to browser JavaScript.

For a local host-name fixture, map `woocommerce-sandbox.local` to `127.0.0.1`
in the developer machine's hosts file and configure the local web server to use
that host. A loopback URL such as `http://127.0.0.1:8080` is also accepted.
Then start the API with a non-production `NODE_ENV`, the accepted database
`DATABASE_URL`, and:

```sh
MODA_WOOCOMMERCE_CONNECTION_MODE=local-development npm run dev
```

Submit the connect request from a server-side PHP client, then use the returned
installation ID and credential only from PHP for
`GET /v1/woocommerce/installation`. The local mode still resolves and pins the
target address, rejects mixed local/public DNS results, validates HTTPS
certificates when HTTPS is used, and does not permit arbitrary public HTTP.

The PostgreSQL transaction and race suite uses a fresh invocation-owned Docker
container and drops it after completion:

```sh
npm run test:integration
```

### ARCH-035 Woo checkout and order activity capture (API-008/API-019)

`POST /v1/woocommerce/activity` accepts `woo.activity.v1` `CHECKOUT_UPDATED`,
`ORDER_PLACED`, `ORDER_PAID`, and `ORDER_CANCELLED` from an active Woo installation (existing `X-Moda-Installation-Id` and `Authorization:
Bearer ...` headers). The Shop identity is resolved by the existing installation
credential authenticator, never read from event JSON. See
`openapi/woocommerce-activity-v1.yaml` and
`tests/fixtures/woocommerce/activity/checkout.json` for the authoritative bounded
snapshot, contact and line-item fields. Orders require `orderId`, observed Woo
`status`, and an `order.checkoutKey` identical to the envelope `checkoutKey`;
uncorrelated orders are rejected without matching customer contact details.

Configure the API with the same `REDIS_URL` used by the worker infrastructure.
The producer is lazy and optional: without working Redis, only this capture route
returns `503 queue_unavailable` within a bounded Redis readiness wait, rather
than hanging the request; unrelated merchant/API routes continue serving.
Successful `202` requires BullMQ acceptance into `woo-checkout-capture-v1`
for checkout updates or `woo-order-capture-v1` for order lifecycle events.
Order-before-checkout is valid; these capture-only jobs make no recovery,
settlement, WhatsApp, billing, or payment-state transitions. The job payload contains the authenticated
`shopId`, validated checkout envelope and SHA-256 content digest; the BullMQ
job ID is SHA-256 of the authenticated Shop and stable event ID. Identical
retained replays are accepted; conflicting retained replays return `409` where
observable. Completed jobs may expire after one day, so this is **not** a
permanent event receipt, replay archive or business-state record.

No Woo job goes to a Shopify queue or any CheckoutRecovery, messaging or billing
handler. Deploy the checkout and order consumers (BACKGROUND-001/002) before enabling
the matching Woo plugin publishers (WOOCOMMERCE-007/008). Redis URL wiring in deployment is owned by Gateway, not this API patch.

Focused verification: `npm run test:arch035-woo-activity:unit`,
`npm run test:arch035-woo-activity:redis` (disposable Docker Redis), `npm run
typecheck`, `npm run lint`, `npm run build`.

### Deployment encryption keys

All platform settings and provider credentials use the same deployment key map, `MODA_ENCRYPTION_KEYS_JSON`, and writer selector, `MODA_ENCRYPTION_ACTIVE_KEY_ID`. Before rollout, merge existing wrapping and commerce maps without changing key IDs or key material; stop if one ID refers to different keys. Keep historical keys until no stored records reference them. Stored ciphertext, authenticated data, and key IDs do not change during this naming migration. Configure each environment separately.

The API resolves this map on protected operations and no longer reads encryption keys from `commerce.connectionKeys`. It does not consume or return the Commerce command HMAC signing key. Old encryption variable names are not fallback sources.

## Stripe billing for WooCommerce merchants

Configure Stripe in **Moda Interact Admin → System Controls → Platform Configuration** as a SUPER_ADMIN on the intended deployment.

1. Open **Stripe billing credentials** and save the secret API key, webhook signing secret and subscription product ID from the same Stripe account and mode. Admin seals this record and records changes in configuration history. The API creates monthly Prices from the Moda Interact catalogue.
2. Open **WooCommerce billing provider** and select `stripe` for new billing. The default provider is `woocommerce`. Existing paid subscriptions keep their original provider.

Admin and the API use the same `DEPLOYMENT_ENVIRONMENT_NAME` and deployment encryption keyring to access this record. The API reads the current settings for each billing command and signed webhook, so credential rotation through Admin takes effect without restarting the API.

Register `POST /v1/billing/webhooks/stripe` on the public API hostname with Stripe event API version `2024-06-20`. Subscribe to:

- `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.expired`
- `invoice.paid`, `invoice.payment_failed`, `invoice.voided`
- `customer.subscription.updated`, `customer.subscription.pending_update_applied`, `customer.subscription.deleted`
- `charge.refunded`

Deploy Admin, the API, billing worker and updated WooCommerce connector before enabling Stripe. Use a Stripe test product and webhook to verify a subscription, a plan change that needs payment, a cancellation, and a credit pack. Verify that replaying a paid event leaves available credits unchanged. Keep the Stripe credentials configured in Admin while any Stripe subscriptions are still active.

Plan changes use Stripe's prorations and apply after any required payment is complete. Cancellation takes effect at the end of the paid term. For a Stripe credit-pack refund, create and approve the existing Moda Interact credit hold before issuing the refund in Stripe. The refund webhook settles the held purchase.
