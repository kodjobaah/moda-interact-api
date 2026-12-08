import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";

type Message = {
  id: string;
  direction: string;
  content: string;
  dispatchProviderAccountId: string | null;
};

const receiptContract = "moda.whatsapp.automated-template-parameters.v1";
const sha256 = /^[a-f0-9]{64}$/;

export type ConversationTemplatePreview = {
  headerText: string | null;
  imageUrl: string | null;
  body: string;
  footer: string | null;
  buttons: { label: string; url: string | null }[];
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function receipt(message: Message) {
  if (
    message.direction !== "OUTBOUND" ||
    !message.content.includes(receiptContract)
  )
    return undefined;
  try {
    const value = record(JSON.parse(message.content));
    return value?.contract === receiptContract ? value : undefined;
  } catch {
    return undefined;
  }
}

function substitute(text: unknown, values: readonly unknown[]): string | null {
  if (typeof text !== "string") return null;
  const positions = new Set<number>();
  let missing = false;
  const result = text.replace(/\{\{([1-9]\d*)\}\}/g, (_, position: string) => {
    const index = Number(position) - 1;
    positions.add(index);
    const value = values[index];
    if (typeof value === "string") return value;
    missing = true;
    return "";
  });
  return missing || positions.size !== values.length ? null : result;
}

function safeUrl(value: unknown): URL | null {
  if (typeof value !== "string" || !URL.canParse(value)) return null;
  const url = new URL(value);
  return (url.protocol === "https:" || url.protocol === "http:") &&
    !url.username &&
    !url.password
    ? url
    : null;
}

function compositeUrl(
  parameters: Record<string, unknown>,
  shopId: string,
): string | null {
  const media = record(parameters.outreachCompositeMedia);
  const origin = safeUrl(media?.origin);
  const objectKey = media?.objectKey;
  const identity = parameters.outreachCompositeIdentity;
  const content = parameters.outreachCompositeContent;
  if (
    parameters.imageHeader !== "READY_DERIVATIVE" ||
    !origin ||
    origin.protocol !== "https:" ||
    origin.origin !== media?.origin ||
    typeof objectKey !== "string" ||
    typeof identity !== "string" ||
    !sha256.test(identity) ||
    typeof content !== "string" ||
    !sha256.test(content)
  )
    return null;
  const parts = objectKey.split("/");
  const tenant = createHash("sha256").update(shopId).digest("hex");
  if (
    parts.length !== 11 ||
    parts[0] !== "outreach-composites" ||
    parts[1] !== "v1" ||
    parts[2] !== "woocommerce" ||
    !/^[a-z0-9][a-z0-9._~-]{0,511}$/i.test(parts[3]!) ||
    !/^\d{4}\/\d{2}\/\d{2}$/.test(parts.slice(4, 7).join("/")) ||
    !/^[a-z0-9_-]+$/i.test(parts[7]!) ||
    parts[8] !== tenant ||
    parts[9] !== identity ||
    parts[10] !== `${content}.jpg`
  )
    return null;
  return `${origin.origin}/${objectKey}`;
}

function render(
  components: unknown,
  parameters: Record<string, unknown>,
  shopId: string,
): ConversationTemplatePreview | null {
  if (!Array.isArray(components) || !Array.isArray(parameters.bodyParameters))
    return null;
  const parts = components.map(record);
  const bodies = parts.filter((part) => part?.type === "BODY");
  if (bodies.length !== 1) return null;
  const body = substitute(bodies[0]?.text, parameters.bodyParameters);
  if (!body) return null;

  const header = parts.find((part) => part?.type === "HEADER");
  const headerText =
    header?.format === "TEXT"
      ? substitute(
          header.text,
          parameters.textHeader == null ? [] : [parameters.textHeader],
        )
      : null;
  if (header?.format === "TEXT" && headerText === null) return null;
  const footer = parts.find((part) => part?.type === "FOOTER")?.text;
  const buttons = parts.find((part) => part?.type === "BUTTONS")?.buttons;
  const dynamic = Array.isArray(parameters.dynamicUrlButtons)
    ? parameters.dynamicUrlButtons
    : [parameters.dynamicUrlButton];
  return {
    headerText,
    imageUrl:
      header?.format === "IMAGE" ? compositeUrl(parameters, shopId) : null,
    body,
    footer: typeof footer === "string" ? footer : null,
    buttons: Array.isArray(buttons)
      ? buttons.flatMap((entry, index) => {
          const button = record(entry);
          if (typeof button?.text !== "string") return [];
          const binding = dynamic
            .map(record)
            .find((value) => value?.index === index);
          const url =
            button.type === "URL" && typeof button.url === "string"
              ? (safeUrl(substitute(button.url, binding ? [binding.text] : []))
                  ?.href ?? null)
              : null;
          return [{ label: button.text, url }];
        })
      : [],
  };
}

/** Read historic provider copy by exact dispatch identity, including retired templates. */
export async function readConversationTemplatePreviews(
  db: Pick<PrismaClient, "whatsAppTemplateMetaRegistration">,
  messages: readonly Message[],
  shopId: string,
): Promise<Map<string, ConversationTemplatePreview | null>> {
  const lookup = new Map<
    string,
    {
      wabaId: string;
      providerTemplateName: string;
      providerLanguageCode: string;
    }
  >();
  const previews = new Map<string, ConversationTemplatePreview | null>();
  const requests = messages.flatMap((message) => {
    const parameters = receipt(message);
    if (!parameters) return [];
    previews.set(message.id, null);
    const { templateName, languageCode } = parameters;
    if (
      !message.dispatchProviderAccountId ||
      typeof templateName !== "string" ||
      typeof languageCode !== "string"
    )
      return [];
    const identity = {
      wabaId: message.dispatchProviderAccountId,
      providerTemplateName: templateName,
      providerLanguageCode: languageCode,
    };
    const key = JSON.stringify(Object.values(identity));
    lookup.set(key, identity);
    return [{ id: message.id, key, parameters }];
  });
  if (!lookup.size) return previews;

  const registrations = await db.whatsAppTemplateMetaRegistration.findMany({
    where: { OR: [...lookup.values()] },
    select: {
      wabaId: true,
      providerTemplateName: true,
      providerLanguageCode: true,
      componentsSnapshot: true,
      submittedContentHash: true,
    },
  });
  const snapshots = new Map(
    registrations.map((row) => [
      JSON.stringify([
        row.wabaId,
        row.providerTemplateName,
        row.providerLanguageCode,
      ]),
      row,
    ]),
  );
  for (const request of requests) {
    const snapshot = snapshots.get(request.key);
    if (
      !snapshot ||
      (request.parameters.templateContentHash !== undefined &&
        request.parameters.templateContentHash !==
          snapshot.submittedContentHash)
    )
      continue;
    previews.set(
      request.id,
      render(snapshot.componentsSnapshot, request.parameters, shopId),
    );
  }
  return previews;
}
