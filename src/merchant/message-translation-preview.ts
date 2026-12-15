import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { translateConversationText } from "./conversations/messages/translation.js";

type TranslationInput = Parameters<typeof translateConversationText>[0];
type Translation = Awaited<ReturnType<typeof translateConversationText>>;
type MessageSource = { kind: "recovery" | "support"; id: string };
const digest = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");

/** Caller must resolve the visible source in the authenticated merchant's scope. */
export function createMessageTranslationPreview(
  database: Pick<PrismaClient, "$queryRaw" | "$executeRaw">,
  translate: (input: TranslationInput) => Promise<Translation>,
) {
  const pending = new Map<string, Promise<Translation>>();
  return async (source: MessageSource, input: TranslationInput) => {
    const id = digest(
      JSON.stringify([source.kind, source.id, input.targetLanguage]),
    );
    const sourceDigest = digest(input.text);
    const pendingKey = id + sourceDigest;
    const existing = pending.get(pendingKey);
    if (existing) return existing;

    const preview = async () => {
      const [cached] = await database.$queryRaw<{ translatedBody: string }[]>(
        Prisma.sql`SELECT "translatedBody" FROM "support"."MerchantMessageTranslationPreview"
          WHERE "id" = ${id} AND "sourceDigest" = ${sourceDigest}`,
      );
      if (cached) return { text: cached.translatedBody, translated: true };
      const result = await translate(input);
      if (result.translated) {
        const parent =
          source.kind === "recovery"
            ? Prisma.sql`SELECT "id", NULL::text FROM "whatsapp"."ConversationMessage"
                WHERE "id" = ${source.id} AND "content" = ${input.text} FOR SHARE`
            : Prisma.sql`SELECT NULL::text, "id" FROM "support"."MerchantSupportMessage"
                WHERE "id" = ${source.id} AND "originalBody" = ${input.text} FOR SHARE`;
        await database.$executeRaw(Prisma.sql`
          INSERT INTO "support"."MerchantMessageTranslationPreview"
            ("conversationMessageId", "supportMessageId", "id", "targetLanguageTag", "sourceDigest", "translatedBody")
          SELECT parent.*, ${id}, ${input.targetLanguage}, ${sourceDigest}, ${result.text}
          FROM (${parent}) AS parent
          ON CONFLICT ("id") DO UPDATE SET
            "sourceDigest" = EXCLUDED."sourceDigest", "translatedBody" = EXCLUDED."translatedBody"
          WHERE "MerchantMessageTranslationPreview"."sourceDigest" <> EXCLUDED."sourceDigest"
        `);
      }
      return result;
    };
    const operation = preview();
    pending.set(pendingKey, operation);
    try {
      return await operation;
    } finally {
      pending.delete(pendingKey);
    }
  };
}
