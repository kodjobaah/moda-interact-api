import {
  WooRestoreResolveRequestV1Schema,
  type WooRestoreResolveRequestV1,
} from "@modainteract/moda-interact-shared/woocommerce";
import { decodeStrictJsonBody, readBoundedBody } from "../../http/body.js";
import { singleHeader } from "../../http/headers.js";

export const WOO_RESTORE_RESOLVE_PATH =
  "/v1/woocommerce/recovery-restore/resolve";
export const WOO_RESTORE_BILLING_PHONE_PATH =
  "/v1/woocommerce/recovery-restore/billing-phone";
export const WOO_RESTORE_BILLING_PHONE_VERSION = "woo.restore.billing-phone.v1";
export const MAX_WOO_RESTORE_RESOLVE_BODY_BYTES = 4096;

export type WooRestoreBillingPhoneRequest = Pick<
  WooRestoreResolveRequestV1,
  "recoveryId" | "token"
> & { checkoutKey: string };

export class WooRestoreResolveRequestError extends Error {
  constructor() {
    super("invalid_request");
    this.name = "WooRestoreResolveRequestError";
  }
}

export async function readWooRestoreResolveRequest(
  request: Parameters<typeof readBoundedBody>[0],
): Promise<WooRestoreResolveRequestV1> {
  return parseWooRestoreLink(await readWooRestoreJson(request));
}

export async function readWooRestoreBillingPhoneRequest(
  request: Parameters<typeof readBoundedBody>[0],
): Promise<WooRestoreBillingPhoneRequest> {
  const value = await readWooRestoreJson(request);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new WooRestoreResolveRequestError();
  }
  const { schemaVersion, checkoutKey, ...link } = value as Record<
    string,
    unknown
  >;
  if (
    schemaVersion !== WOO_RESTORE_BILLING_PHONE_VERSION ||
    typeof checkoutKey !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:~-]{0,127}$/.test(checkoutKey)
  ) {
    throw new WooRestoreResolveRequestError();
  }
  const { recoveryId, token } = parseWooRestoreLink({
    ...link,
    schemaVersion: "woo.restore.resolve.v1",
  });
  return { recoveryId, token, checkoutKey };
}

async function readWooRestoreJson(
  request: Parameters<typeof readBoundedBody>[0],
): Promise<unknown> {
  const contentType = singleHeader(request, "content-type");
  const contentEncoding = singleHeader(request, "content-encoding");
  const contentLength = singleHeader(request, "content-length");
  if (
    contentType.count !== 1 ||
    !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(
      contentType.value ?? "",
    ) ||
    contentEncoding.count > 1 ||
    (contentEncoding.count === 1 &&
      contentEncoding.value?.toLowerCase() !== "identity") ||
    contentLength.count > 1 ||
    (contentLength.count === 1 && !/^\d+$/.test(contentLength.value ?? "")) ||
    (contentLength.count === 1 &&
      Number(contentLength.value) > MAX_WOO_RESTORE_RESOLVE_BODY_BYTES)
  ) {
    throw new WooRestoreResolveRequestError();
  }

  let bytes: Buffer;
  try {
    bytes = await readBoundedBody(
      request,
      MAX_WOO_RESTORE_RESOLVE_BODY_BYTES,
      () => new WooRestoreResolveRequestError(),
    );
  } catch {
    throw new WooRestoreResolveRequestError();
  }

  try {
    return decodeStrictJsonBody(bytes);
  } catch {
    throw new WooRestoreResolveRequestError();
  }
}

function parseWooRestoreLink(value: unknown): WooRestoreResolveRequestV1 {
  const parsed = WooRestoreResolveRequestV1Schema.safeParse(value);
  if (
    !parsed.success ||
    Buffer.byteLength(parsed.data.recoveryId, "utf8") > 128 ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(parsed.data.recoveryId) ||
    !/^[A-Za-z0-9_-]{43}$/.test(parsed.data.token)
  ) {
    throw new WooRestoreResolveRequestError();
  }
  return parsed.data;
}
