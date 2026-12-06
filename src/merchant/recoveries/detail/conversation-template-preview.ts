import type { PrismaClient } from "@prisma/client";

type Message = {
  id: string;
  direction: string;
  content: string;
  dispatchProviderAccountId: string | null;
};

const receiptContract = "moda.whatsapp.automated-template-parameters.v1";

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

function render(components: unknown, parameters: Record<string, unknown>) {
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
      : undefined;
  if (headerText === null) return null;
  const footer = parts.find((part) => part?.type === "FOOTER")?.text;
  const buttons = parts.find((part) => part?.type === "BUTTONS")?.buttons;
  return [
    headerText,
    body,
    footer,
    ...(Array.isArray(buttons)
      ? buttons.map((button) => record(button)?.text)
      : []),
  ]
    .filter((part): part is string => typeof part === "string" && !!part)
    .join("\n");
}

/** Read historic provider copy by exact dispatch identity, including retired templates. */
export async function readConversationTemplatePreviews(
  db: Pick<PrismaClient, "whatsAppTemplateMetaRegistration">,
  messages: readonly Message[],
): Promise<Map<string, string | null>> {
  const lookup = new Map<
    string,
    {
      wabaId: string;
      providerTemplateName: string;
      providerLanguageCode: string;
    }
  >();
  const previews = new Map<string, string | null>();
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
    },
  });
  const snapshots = new Map(
    registrations.map((row) => [
      JSON.stringify([
        row.wabaId,
        row.providerTemplateName,
        row.providerLanguageCode,
      ]),
      row.componentsSnapshot,
    ]),
  );
  for (const request of requests) {
    previews.set(
      request.id,
      render(snapshots.get(request.key), request.parameters),
    );
  }
  return previews;
}
