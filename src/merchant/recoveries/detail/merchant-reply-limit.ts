import { createHash } from "node:crypto";
import { commerceStoreHostname } from "@modainteract/moda-interact-shared/commerce";
import {
  buildCompactRecoveryReplyDeliveryPlan,
  MAX_WHATSAPP_TEXT_LENGTH,
  renderPublishedRecoveryReplyBoundaries,
  selectPublishedRecoveryReplyLayout,
  type VerifiedWrapperContext,
  type WrapperSlot,
} from "@modainteract/moda-interact-shared/commerce/presentation";

const maxMerchantTextLength = 4000;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

type RecoveryReplyLimitInput = {
  shopId: string;
  conversationId: string;
  shopDomain: string;
  brandName: string | null;
  checkoutUrl: string | null;
  customerFirstName: string | null;
  conversationLanguageTag: string | null;
  merchantLanguageTag: string | null;
  slots: readonly WrapperSlot[];
};

/** Reserve room for the published layout and for a reply whose photo is unavailable. */
export function merchantReplyMaxLength(input: RecoveryReplyLimitInput): number {
  const host = commerceStoreHostname(input.shopDomain);
  const checkout = URL.canParse(input.checkoutUrl ?? "")
    ? new URL(input.checkoutUrl!)
    : null;
  if (!host || !checkout || checkout.protocol !== "https:" ||
      checkout.hostname !== host || checkout.username || checkout.password || checkout.port) {
    return maxMerchantTextLength;
  }
  const variables = {
    "shop.name": input.brandName?.trim() || host,
    "shop.websiteUrl": `https://${host}`,
    "checkout.url": checkout.href,
  };
  const context: VerifiedWrapperContext = {
    shopId: input.shopId,
    conversationId: input.conversationId,
    conversationLanguageTag: input.conversationLanguageTag,
    merchantLanguageTag: input.merchantLanguageTag,
    checkoutAvailable: true,
    variables: {
      ...variables,
      ...(input.brandName?.trim() ? { "shopBrand.brandName": input.brandName.trim() } : {}),
      ...(input.customerFirstName?.trim() ? { "customer.firstName": input.customerFirstName.trim() } : {}),
    },
  };
  const selected = selectPublishedRecoveryReplyLayout({ slots: input.slots, context, digest });
  if (!selected && input.slots.some(({ audience }) => audience === "SHARED")) return 0;

  const probe = "x";
  const boundaries = selected && renderPublishedRecoveryReplyBoundaries({
    reference: selected.reference,
    variables,
    shopId: input.shopId,
    conversationId: input.conversationId,
    digest,
    body: probe,
  });
  if (selected && !boundaries) return 0;

  try {
    const { parts } = buildCompactRecoveryReplyDeliveryPlan({
      answer: probe,
      shopName: variables["shop.name"],
      shopUrl: variables["shop.websiteUrl"],
      checkoutUrl: checkout.href,
      locale: selected?.reference.languageTag ?? "en",
      maxDeliveryParts: 1,
    });
    const logicalLength = boundaries
      ? boundaries.header.length + boundaries.body.length + boundaries.footer.length
      : 0;
    return Math.max(0, Math.min(
      maxMerchantTextLength,
      MAX_WHATSAPP_TEXT_LENGTH - Math.max(logicalLength, parts[0]!.plan.body.length) + probe.length,
    ));
  } catch {
    return 0;
  }
}
