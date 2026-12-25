import { createHash } from "node:crypto";
import { normalizeRecipientPhone } from "@modainteract/moda-interact-shared/identity";
import type { Redis } from "ioredis";
import { WooConsentHttpError } from "./contract.js";

export const WOO_CHECKOUT_CHOICE_VERSION = "woo.checkout-consent.v1";

export type WooCheckoutChoice = {
  schemaVersion: typeof WOO_CHECKOUT_CHOICE_VERSION;
  checkoutKey: string;
  requestId: string;
  canonicalPhone: string;
  checked: boolean;
  explicitUncheck: boolean;
  occurredAt: string;
};

export type RecordWooCheckoutChoice = (
  shopId: string,
  choice: WooCheckoutChoice,
) => Promise<void>;

export function parseWooCheckoutChoice(value: object): WooCheckoutChoice {
  const input = value as Record<string, unknown>;
  const keys = [
    "schemaVersion",
    "checkoutKey",
    "requestId",
    "canonicalPhone",
    "checked",
    "explicitUncheck",
    "occurredAt",
  ];
  if (
    Object.keys(input).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(input, key)) ||
    input.schemaVersion !== WOO_CHECKOUT_CHOICE_VERSION ||
    typeof input.checkoutKey !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:~-]{0,127}$/.test(input.checkoutKey) ||
    typeof input.requestId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(input.requestId) ||
    typeof input.checked !== "boolean" ||
    typeof input.explicitUncheck !== "boolean" ||
    (input.checked && input.explicitUncheck) ||
    typeof input.canonicalPhone !== "string" ||
    !/^[1-9][0-9]{6,14}$/.test(input.canonicalPhone) ||
    typeof input.occurredAt !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(input.occurredAt) ||
    !Number.isFinite(Date.parse(input.occurredAt)) ||
    new Date(input.occurredAt).toISOString() !== input.occurredAt
  ) {
    throw new WooConsentHttpError(400, "invalid_request");
  }
  const phone = normalizeRecipientPhone(`+${input.canonicalPhone}`);
  if (!phone.ok || phone.e164.slice(1) !== input.canonicalPhone) {
    throw new WooConsentHttpError(422, "recipient_mismatch");
  }
  return {
    schemaVersion: WOO_CHECKOUT_CHOICE_VERSION,
    checkoutKey: input.checkoutKey,
    requestId: input.requestId,
    canonicalPhone: input.canonicalPhone,
    checked: input.checked,
    explicitUncheck: input.explicitUncheck,
    occurredAt: input.occurredAt,
  };
}

// Same checkout retention limit and identity as Woo recovery candidates.
const RETENTION_SECONDS = 30 * 24 * 60 * 60;
const WRITE_CHECKOUT_CHOICE = `
local previous = redis.call('GET', KEYS[1])
if previous then
  local value = cjson.decode(previous)
  if value.requestId == ARGV[1] then
    if value.checked == cjson.decode(ARGV[3]).checked then return 1 end
    return 0
  end
  if redis.call('EXISTS', KEYS[2]) == 1 or value.occurredAt > ARGV[2] then return 0 end
  if value.occurredAt == ARGV[2] and not value.checked then return 0 end
end
redis.call('SET', KEYS[1], ARGV[3], 'EX', ARGV[4])
redis.call('SET', KEYS[2], '1', 'EX', 300)
return 1
`;

export async function storeWooCheckoutChoice(
  redis: Pick<Redis, "eval">,
  shopId: string,
  choice: WooCheckoutChoice,
): Promise<void> {
  const age = Date.now() - Date.parse(choice.occurredAt);
  if (age < -5_000 || age > 300_000) {
    throw new WooConsentHttpError(409, "stale_consent_action");
  }
  const digest = createHash("sha256")
    .update(shopId)
    .update("\0")
    .update(choice.checkoutKey)
    .digest("hex");
  // Keep only the checkout choice and its ordering data, with no recipient.
  const { checked, requestId, occurredAt } = choice;
  const key = `woocommerce:checkout-consent:{${digest}}`;
  const result = await redis.eval(
    WRITE_CHECKOUT_CHOICE,
    2,
    key,
    `${key}:request:${requestId}`,
    requestId,
    occurredAt,
    JSON.stringify({ checked, requestId, occurredAt }),
    RETENTION_SECONDS,
  );
  if (result !== 1) throw new WooConsentHttpError(409, "stale_consent_action");
}
