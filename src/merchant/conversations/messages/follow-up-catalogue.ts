import { Prisma } from "@prisma/client";
import type { MerchantOutreachAttempt } from "../../recoveries/detail/merchant-outreach.js";
import type { TransactionMessagingSenderFactory } from "../../../platform-configuration/composition.js";

export type SenderWabaReader = TransactionMessagingSenderFactory;
export type FollowUpChoice = Readonly<{ name: string; language: string }>;
export type FollowUpChoicesResponse = Readonly<{
  schemaVersion: 1;
  templates: readonly FollowUpChoice[];
}>;

const providerName = /^[a-z][a-z0-9_]{0,254}$/;
const providerLanguage = /^[a-z]{2,3}(?:_[A-Z]{2})?$/;
const waba = /^\d{4,32}$/;
const hash = /^[0-9a-f]{64}$/;
const PURPOSES = new Set([
  "FOLLOW_UP_NO_OFFER",
  "FOLLOW_UP_CODE_OFFER",
  "FOLLOW_UP_AUTOMATIC_OFFER",
]);
const MAX_QUERY_ROWS = 300;
const MAX_PUBLIC_CHOICES = 30;
export const PROVIDER_APPROVAL_MAX_AGE_MS = 60 * 60_000;

/** Bounded projection of canonical approval and frozen binding metadata.
 * Provider credentials are never included in the catalogue.
 */
export interface FollowUpRow {
  bindings?: unknown;
  components?: unknown;
  variantId: string;
  shopId: string;
  providerAccountId: string;
  purpose: string;
  languageTag: string;
  name: string;
  language: string;
  variantProviderId: string | null;
  registrationId: string | null;
  registrationWaba: string | null;
  registrationName: string | null;
  registrationLanguage: string | null;
  registrationProviderId: string | null;
  category: string | null;
  providerStatus: string | null;
  submissionState: string | null;
  failureCode: string | null;
  lastReconciledAt: Date | null;
  driftDetectedAt: Date | null;
  submittedHash: string | null;
  observedHash: string | null;
  observedCategory: string | null;
  localeTag: string | null;
  localeLanguage: string | null;
  localeStatus: string | null;
  definitionKind: string | null;
  definitionPurpose: string | null;
  definitionOffer: string | null;
  definitionStatus: string | null;
  definitionName: string | null;
  definitionCategory: string | null;
  publishedAt: Date | null;
  retiredAt: Date | null;
}

export function validFollowUpRow(
  row: FollowUpRow,
  shopId: string,
  senderWaba: string,
  now: Date,
): boolean {
  if (
    row.shopId !== shopId ||
    !waba.test(senderWaba) ||
    row.providerAccountId !== senderWaba ||
    row.registrationWaba !== senderWaba ||
    !PURPOSES.has(row.purpose) ||
    !providerName.test(row.name) ||
    !providerLanguage.test(row.language) ||
    !row.registrationId ||
    row.registrationName !== row.name ||
    row.registrationLanguage !== row.language ||
    !row.variantProviderId ||
    row.registrationProviderId !== row.variantProviderId ||
    row.localeLanguage !== row.language ||
    row.localeTag !== row.languageTag ||
    row.localeStatus !== "REVIEWED" ||
    row.definitionKind !== "META_RECOVERY" ||
    row.definitionPurpose !== "FOLLOW_UP" ||
    row.definitionOffer !== row.purpose.slice("FOLLOW_UP_".length) ||
    row.definitionStatus !== "PUBLISHED" ||
    !row.publishedAt ||
    row.retiredAt ||
    row.definitionName !== row.name ||
    row.definitionCategory !== row.category ||
    row.providerStatus !== "APPROVED" ||
    !["SUBMITTED", "CONFIRMED", "APPROVED"].includes(
      row.submissionState ?? "",
    ) ||
    row.failureCode !== null ||
    row.driftDetectedAt !== null ||
    !row.submittedHash ||
    !hash.test(row.submittedHash) ||
    (row.observedHash !== null && row.observedHash !== row.submittedHash) ||
    (row.observedCategory !== null && row.observedCategory !== row.category)
  )
    return false;
  const reconciled = row.lastReconciledAt?.getTime();
  return (
    reconciled !== undefined &&
    Number.isFinite(reconciled) &&
    reconciled <= now.getTime() &&
    now.getTime() - reconciled <= PROVIDER_APPROVAL_MAX_AGE_MS
  );
}

/** List verified identities in the preferred format and greeting tier per locale.
 * The confirmed first-message receipt selects the offer presentation. The worker
 * independently revalidates the exact template selected by the merchant.
 */
export function choicesFromRows(
  rows: readonly FollowUpRow[],
  shopId: string,
  senderWaba: string,
  now: Date,
  context?: { purpose: string; hasName: boolean },
): FollowUpChoice[] {
  if (rows.length > MAX_QUERY_ROWS) return [];
  const purpose = context?.purpose ?? "FOLLOW_UP_NO_OFFER";
  const byLanguage = new Map<string, FollowUpRow[]>();
  const identityCounts = new Map<string, number>();
  const identity = (row: FollowUpRow) => `${row.name}|${row.language}`;
  for (const row of rows) {
    if (
      row.shopId !== shopId ||
      row.providerAccountId !== senderWaba ||
      !PURPOSES.has(row.purpose)
    )
      return [];
    if (row.purpose !== purpose) continue;
    const key = identity(row);
    identityCounts.set(key, (identityCounts.get(key) ?? 0) + 1);
    const group = byLanguage.get(row.languageTag) ?? [];
    group.push(row);
    byLanguage.set(row.languageTag, group);
  }

  const selected: FollowUpChoice[] = [];
  const needsName = (row: FollowUpRow) => {
    const bindings = row.bindings as
      { header?: unknown; body?: unknown } | undefined;
    return [bindings?.header, bindings?.body].some(
      (section) =>
        Array.isArray(section) &&
        section.some((binding) => binding?.variable === "customer.firstName"),
    );
  };
  for (const group of byLanguage.values()) {
    const imageRows: FollowUpRow[] = [];
    const textRows: FollowUpRow[] = [];
    for (const row of group) {
      if (
        identityCounts.get(identity(row)) !== 1 ||
        !validFollowUpRow(row, shopId, senderWaba, now) ||
        !Array.isArray(row.components)
      )
        continue;
      const headers = row.components.filter(
        (component) => component?.type === "HEADER",
      );
      if (headers.length === 1 && headers[0].format === "IMAGE")
        imageRows.push(row);
      else if (
        headers.length === 0 ||
        (headers.length === 1 && headers[0].format === "TEXT")
      )
        textRows.push(row);
    }
    for (const presentation of [imageRows, textRows]) {
      const named = presentation.filter(needsName);
      const candidates =
        context?.hasName && named.length
          ? named
          : presentation.filter((row) => !needsName(row));
      if (!candidates.length) continue;
      selected.push(
        ...candidates.map(({ name, language }) => ({ name, language })),
      );
      break;
    }
  }
  return selected
    .sort(
      (a, b) =>
        a.language.localeCompare(b.language, "en") ||
        a.name.localeCompare(b.name, "en"),
    )
    .slice(0, MAX_PUBLIC_CHOICES);
}

export async function readEligibleFollowUpChoices(
  tx: Prisma.TransactionClient,
  shopId: string,
  sender: SenderWabaReader | undefined,
  now: Date,
  outreach?: {
    recoveryId: string;
    conversationId: string;
    initial: MerchantOutreachAttempt;
  },
): Promise<FollowUpChoice[]> {
  // A missing or misconfigured sender must never permit a guessed provider WABA.
  if (!sender) return [];
  const senderWaba = await sender(tx).readMessagingSenderWabaId();
  if (!waba.test(senderWaba)) return [];
  let context: { purpose: string; hasName: boolean } | undefined;
  if (outreach) {
    const { recoveryId, conversationId, initial } = outreach;
    const recovery = await tx.checkoutRecovery.findFirst({
      where: { id: recoveryId, shopId },
      select: {
        customer: { select: { firstName: true } },
        conversation: { select: { id: true } },
      },
    });
    if (
      recovery?.conversation?.id !== conversationId ||
      initial.checkoutRecoveryId !== recoveryId ||
      !initial.sentAt ||
      !initial.outboundMessageId
    )
      return [];
    const message = await tx.conversationMessage.findUnique({
      where: { id: initial.outboundMessageId },
      select: {
        conversationId: true,
        content: true,
        status: true,
        providerMessageId: true,
        direction: true,
        senderType: true,
      },
    });
    if (
      !message?.providerMessageId ||
      message.conversationId !== conversationId ||
      !["SENT", "DELIVERED", "READ"].includes(message.status) ||
      (initial.sequence >= 3 &&
        !["DELIVERED", "READ"].includes(message.status)) ||
      message.direction !== "OUTBOUND" ||
      message.senderType !== "AUTOMATION"
    )
      return [];
    let receipt;
    try {
      receipt = JSON.parse(message.content);
    } catch {
      return [];
    }
    if (receipt?.contract !== "moda.whatsapp.automated-template-parameters.v1")
      return [];
    const promise = receipt.recoveryPromise;
    let offer = promise?.kind;
    if (offer === "CHECKOUT_DISCOUNT") {
      const offers = promise.offerSet?.offers;
      if (
        promise.offerSet?.schemaVersion !==
          "moda.outreach.checkout-offers.v1" ||
        !Array.isArray(offers) ||
        offers.length !== 1
      )
        return [];
      offer =
        offers[0]?.method === "CODE"
          ? "CODE_OFFER"
          : offers[0]?.method === "AUTOMATIC"
            ? "AUTOMATIC_OFFER"
            : null;
    }
    if (!["NO_OFFER", "CODE_OFFER", "AUTOMATIC_OFFER"].includes(offer))
      return [];
    context = {
      purpose: `FOLLOW_UP_${offer}`,
      hasName: Boolean(recovery?.customer?.firstName?.trim()),
    };
  }
  const rows = await tx.$queryRaw<FollowUpRow[]>(Prisma.sql`
    SELECT v."id" AS "variantId", v."shopId", v."providerAccountId", v."purpose",
      v."languageTag", v."providerTemplateName" AS "name",
      v."providerLanguageCode" AS "language", v."providerTemplateId" AS "variantProviderId",
      r."parameterBindingsSnapshot" AS "bindings", r."componentsSnapshot" AS "components", r."id" AS "registrationId", r."wabaId" AS "registrationWaba",
      r."providerTemplateName" AS "registrationName",
      r."providerLanguageCode" AS "registrationLanguage",
      r."providerTemplateId" AS "registrationProviderId", r."category",
      r."providerStatus", r."submissionState", r."failureCode", r."lastReconciledAt",
      r."driftDetectedAt", r."submittedContentHash" AS "submittedHash",
      r."lastObservedContentHash" AS "observedHash",
      r."lastObservedCategory" AS "observedCategory",
      l."languageTag" AS "localeTag", l."providerLanguageCode" AS "localeLanguage",
      l."status" AS "localeStatus", d."kind" AS "definitionKind",
      d."purpose" AS "definitionPurpose", d."offerType" AS "definitionOffer",
      d."status" AS "definitionStatus", d."providerTemplateName" AS "definitionName",
      d."category" AS "definitionCategory", d."publishedAt", d."retiredAt"
    FROM "whatsapp"."WhatsAppTemplateVariant" v
    LEFT JOIN "whatsapp"."WhatsAppTemplateMetaRegistration" r ON r."id" = v."metaRegistrationId"
    LEFT JOIN "whatsapp"."WhatsAppTemplateLocale" l ON l."id" = r."localeId"
    LEFT JOIN "whatsapp"."WhatsAppTemplateDefinition" d ON d."id" = l."definitionId"
    WHERE v."shopId" = ${shopId} AND v."providerAccountId" = ${senderWaba}
      AND v."purpose" IN ('FOLLOW_UP_NO_OFFER','FOLLOW_UP_CODE_OFFER','FOLLOW_UP_AUTOMATIC_OFFER')
      AND v."enabled" = true AND v."status" = 'APPROVED'::"whatsapp"."WhatsAppTemplateStatus"
    ORDER BY v."purpose", v."languageTag", v."providerTemplateName", v."id"
    LIMIT ${MAX_QUERY_ROWS + 1}
  `);
  return choicesFromRows(rows, shopId, senderWaba, now, context);
}

export function allowedFollowUpChoice(
  choices: readonly FollowUpChoice[],
  name: string,
  language: string,
): boolean {
  return choices.some(
    (choice) => choice.name === name && choice.language === language,
  );
}
