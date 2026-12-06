import assert from "node:assert/strict";
import { test } from "node:test";
import {
  readTranslationInput,
  suggestedReplyLanguage,
  translateConversationText,
} from "../../../../../src/merchant/conversations/messages/translation.js";

test("requests plain-text translation with a server-side API key", async () => {
  const input = { text: "Is delivery free?", targetLanguage: "fr" };
  const result = await translateConversationText(
    input,
    async () => "fixture-key",
    async (url, options) => {
      assert.equal(
        url,
        "https://translation.googleapis.com/language/translate/v2",
      );
      assert.equal(
        new Headers(options?.headers).get("x-goog-api-key"),
        "fixture-key",
      );
      assert.deepEqual(JSON.parse(String(options?.body)), {
        q: input.text,
        target: "fr",
        format: "text",
        model: "nmt",
      });
      return Response.json({
        data: {
          translations: [
            { translatedText: "La livraison est-elle gratuite ?" },
          ],
        },
      });
    },
  );
  assert.deepEqual(result, {
    text: "La livraison est-elle gratuite ?",
    translated: true,
  });
});

test("returns either author's exact original text on provider or key failure", async () => {
  for (const text of ["  Merci !\n", " Keep this draft. "]) {
    const input = { text, targetLanguage: "en" };
    const expected = { text, translated: false };
    for (const response of [
      () => new Response(null, { status: 429 }),
      () => Response.json({ data: { translations: [{ translatedText: "" }] } }),
      () => new Response("invalid JSON"),
    ]) {
      assert.deepEqual(
        await translateConversationText(
          input,
          async () => "fixture-key",
          async () => response(),
        ),
        expected,
      );
    }
    assert.deepEqual(
      await translateConversationText(
        input,
        async () => {
          throw new Error("credential unavailable");
        },
        async () => assert.fail("Google must not be called without a key"),
      ),
      expected,
    );
  }
});

test("validates a bounded translation request without coercion", () => {
  assert.deepEqual(
    readTranslationInput({ text: " Bonjour ", targetLanguage: "en" }),
    {
      text: " Bonjour ",
      targetLanguage: "en",
    },
  );
  assert.equal(
    readTranslationInput({ text: "x".repeat(4001), targetLanguage: "fr" }),
    null,
  );
  assert.equal(
    readTranslationInput({
      text: "text",
      targetLanguage: "http://example.test",
    }),
    null,
  );
  assert.equal(
    readTranslationInput({
      text: "text",
      targetLanguage: "fr",
      apiKey: "ignored",
    }),
    null,
  );
});

test("suggests established customer language before the language of the sent initial template", () => {
  const template = JSON.stringify({
    contract: "moda.whatsapp.automated-template-parameters.v1",
    languageCode: "fr",
  });
  assert.equal(suggestedReplyLanguage("es", "DETECTED", template), "es");
  assert.equal(
    suggestedReplyLanguage("en", "MERCHANT_DEFAULT", template),
    "fr",
  );
  assert.equal(
    suggestedReplyLanguage("en", "MERCHANT_DEFAULT", "legacy body"),
    "en",
  );
});
