# Merchant recovery delivery read (5d.1)

`GET /v1/merchant/recoveries/{recoveryId}/delivery` is a new, read-only,
installation-authenticated WooCommerce endpoint. No change is made to the
existing detail, outreach, message or related-recovery response shapes.
The Shopify app uses the same pure projector and bounded server reader with
its already authenticated shop identity. The UI/loader integration is a
separate change; do not expose the Shopify reader with a client-supplied shop ID.

The OpenAPI contract is `openapi/merchant-recovery-delivery-v1.yaml`. Both
logical slots preserve ordered physical history and use the existing validated
outreach lineage, not the highest global sequence. Retry counts describe
physical additional attempts, including preparation, under the current
configured budget. An uncertain outcome or conflicting chain is not a failure
or permission to retry. Provider acceptance is not delivery.

`recordedNotBeforeAt` is the persisted lower bound for this intent. A past
bound means awaiting revalidation, not late execution. It does not incorporate
cross-merchant recipient history, the worker feature flag, live provider
clearance, current sender validation or a new funding decision. Do not label
it a guaranteed next send. Repair/review evidence recorded in the DB is a
candidate for revalidation, not proof it is still valid. No cross-merchant
recipient history or repair evidence text is returned.

Credit state is derived from the same-merchant canonical attempt reservation
and its exact positive/negative ledger relationship, not the current pricing
plan or support messages. Historic failures without retry intents can still
have canonical compensation evidence. `RESTORED_SPENDABLE` describes the
historical restoration, not today's available balance; `HELD_FOR_REFUND` and
`HISTORICAL_ONLY` are not spendable restoration. Missing or conflicting evidence
is distinct from a debit or restoration. No attempt-level attribution is
fabricated for legacy or continuation sources that cannot be matched exactly.

Both server readers must be kept in sync. The Shopify mirror of
`outreach-projection.ts`, `delivery-projection.ts`, `delivery-credit.ts` and
`delivery-read.ts` is byte-identical to the API files at this increment, as is
the pre-existing `outreach-lineage.ts` port. No new Shared package pin is
required. Both consumers must generate Prisma from the approved 4c.2c database
revision (or a compatible descendant containing the new repair evidence models).

The API boundary revalidates the exact response shape and denies extra fields.
Authentication, same-shop recovery/conversation/customer ownership and bounded
history are rechecked inside a repeatable-read transaction. Merchant UI
translations and all presentation are deferred to 5d.2; Admin diagnostics to
5d.3. No merchant mutation or direct send is provided.
