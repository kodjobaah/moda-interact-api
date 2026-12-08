import { createHash } from "node:crypto";
import { ConversationDeliveryPartState } from "@prisma/client";

export type ConversationDeliveryPreview = {
  ordinal: number;
  state: ConversationDeliveryPartState;
  body: string | null;
  imageUrl: string | null;
  hasImage: boolean;
  sentAt: string | null;
  deliveredAt: string | null;
  readAt: string | null;
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function timestamp(value: unknown): string | null {
  return value instanceof Date ? value.toISOString() : null;
}

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function isHash(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function imageUrl(kind: string, value: unknown, shopId: string): string | null {
  const image = record(value);
  if (
    !image ||
    !isHash(image.contentSha256) ||
    typeof image.publicUrl !== "string"
  )
    return null;
  if (!URL.canParse(image.publicUrl)) return null;
  const url = new URL(image.publicUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.port)
    return null;

  let key: string;
  if (kind === "IMAGE") {
    if (
      image.shopId !== shopId ||
      typeof image.productId !== "string" ||
      !(image.variantId === null || typeof image.variantId === "string")
    )
      return null;
    const pair = hash(
      JSON.stringify({
        productId: image.productId,
        variantId: image.variantId,
      }),
    );
    key = `conversation-products/v1/${hash(shopId)}/${pair}/${image.contentSha256}.jpg`;
  } else if (kind === "BRAND_IMAGE") {
    const origin = record(image.origin);
    if (
      origin?.shopId !== shopId ||
      origin.kind !== "SHOP_BRAND" ||
      typeof origin.shopDomain !== "string" ||
      !/^[a-z0-9][a-z0-9.-]*$/i.test(origin.shopDomain) ||
      (origin.role !== "LOGO" && origin.role !== "SQUARE_LOGO") ||
      (image.contentType !== "image/jpeg" &&
        image.contentType !== "image/png") ||
      image.publicOrigin !== url.origin
    )
      return null;
    const extension = image.contentType === "image/png" ? "png" : "jpg";
    key = `shop-brands/${origin.shopDomain}/${origin.role.toLowerCase()}/sha256-${image.contentSha256}.${extension}`;
  } else {
    const tenant = hash(shopId);
    if (
      record(image.provenance)?.shopId !== shopId ||
      image.tenantSha256 !== tenant ||
      !isHash(image.renderIdentitySha256) ||
      image.publicOrigin !== url.origin
    )
      return null;
    key = `conversation-composites/v2/${tenant}/${image.renderIdentitySha256}/${image.contentSha256}.jpg`;
  }
  return image.objectKey === key && image.publicUrl === `${url.origin}/${key}`
    ? image.publicUrl
    : null;
}

export function projectConversationImage(
  value: unknown,
  body: string | null,
  shopId: string,
): string | null {
  let plan = record(value);
  if (plan?.kind === "RECOVERY_AGENT_REPLY") plan = record(plan.presentation);
  if (plan?.kind === "RECOVERY_BRAND_MEDIA") plan = record(plan.plan);
  return plan &&
    plan.body === body &&
    (plan.kind === "IMAGE" || plan.kind === "BRAND_IMAGE")
    ? imageUrl(plan.kind, plan.image, shopId)
    : null;
}

/** Historical provider payloads for the owned conversation. No source URLs or provider IDs reach the browser. */
export function projectConversationDeliveryParts(
  value: unknown,
  shopId: string,
): ConversationDeliveryPreview[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const part = record(entry);
    const state = part?.state as ConversationDeliveryPartState;
    if (
      !part ||
      typeof part.ordinal !== "number" ||
      !Object.values(ConversationDeliveryPartState).includes(state)
    )
      return [];
    const payload = record(part.payload);
    const kind = payload?.kind;
    const hasImage =
      kind === "IMAGE" || kind === "BRAND_IMAGE" || kind === "COMPOSITE_IMAGE";
    return [
      {
        ordinal: part.ordinal,
        state,
        body: typeof payload?.body === "string" ? payload.body : null,
        imageUrl: hasImage ? imageUrl(kind, payload?.image, shopId) : null,
        hasImage,
        sentAt: timestamp(part.acknowledgedAt),
        deliveredAt: timestamp(part.deliveredAt),
        readAt: timestamp(part.readAt),
      },
    ];
  });
}
