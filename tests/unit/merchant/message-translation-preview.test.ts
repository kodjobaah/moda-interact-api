import assert from "node:assert/strict";
import test from "node:test";
import type { Prisma, PrismaClient } from "@prisma/client";
import { createMessageTranslationPreview } from "../../../src/merchant/message-translation-preview.js";

test("a successful preview is reused across readers, scoped to message, text and language", async () => {
  const saved = new Map<string, { digest: string; translatedBody: string }>();
  const database = {
    async $queryRaw(query: Prisma.Sql) {
      const [id, digest] = query.values;
      assert(typeof id === "string");
      const row = saved.get(id);
      return row && row.digest === digest ? [row] : [];
    },
    async $executeRaw(query: Prisma.Sql) {
      const [id, , digest, translatedBody] = query.values;
      assert(
        typeof id === "string" &&
          typeof digest === "string" &&
          typeof translatedBody === "string",
      );
      saved.set(id, { digest, translatedBody });
      return 1;
    },
  } as unknown as Pick<PrismaClient, "$queryRaw" | "$executeRaw">;
  let calls = 0;
  const translate = async ({
    text,
    targetLanguage,
  }: {
    text: string;
    targetLanguage: string;
  }) => {
    calls++;
    return { text: `${targetLanguage}: ${text}`, translated: text !== "retry" };
  };
  const first = createMessageTranslationPreview(database, translate);
  const source = { kind: "recovery", id: "message-a" } as const;
  const input = { text: "Hello", targetLanguage: "fr" };
  assert.deepEqual(
    await Promise.all([first(source, input), first(source, input)]),
    [
      { text: "fr: Hello", translated: true },
      { text: "fr: Hello", translated: true },
    ],
  );
  const next = createMessageTranslationPreview(database, translate);
  assert.deepEqual(await next(source, input), {
    text: "fr: Hello",
    translated: true,
  });
  assert.equal(calls, 1);
  await next(source, { ...input, targetLanguage: "de" });
  await next({ ...source, kind: "support" }, input);
  await next(source, { ...input, text: "Changed" });
  await next(source, { ...input, text: "retry" });
  await next(source, { ...input, text: "retry" });
  assert.equal(calls, 6);
});
