type TranslationInput = { text: string; targetLanguage: string };
const translationLanguagePattern = /^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/;

export function normalizeTranslationLanguage(value: unknown): string | null {
  if (typeof value !== "string" || !translationLanguagePattern.test(value))
    return null;
  const [base, suffix] = value.split("-");
  if (base === "no" && !suffix) return "nb";
  return suffix
    ? `${base}-${suffix.length === 2 ? suffix.toUpperCase() : suffix[0]!.toUpperCase() + suffix.slice(1).toLowerCase()}`
    : base!;
}

export function readTranslationInput(value: unknown): TranslationInput | null {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 2)
    return null;
  const { text, targetLanguage } = value as Partial<TranslationInput>;
  if (
    typeof text !== "string" ||
    !text.trim() ||
    text.length > 4000 ||
    typeof targetLanguage !== "string" ||
    !translationLanguagePattern.test(targetLanguage)
  )
    return null;
  return { text, targetLanguage };
}

/** A failed preview always returns the original text. It never sends a message. */
export async function translateConversationText(
  input: TranslationInput,
  loadKey: () => Promise<string>,
  request = fetch,
): Promise<{ text: string; translated: boolean }> {
  try {
    const response = await request(
      "https://translation.googleapis.com/language/translate/v2",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": await loadKey(),
        },
        redirect: "error",
        body: JSON.stringify({
          q: input.text,
          target: input.targetLanguage === "nb" ? "no" : input.targetLanguage,
          format: "text",
          model: "nmt",
        }),
        signal: AbortSignal.timeout(5000),
      },
    );
    if (response.ok) {
      const result = await response.json();
      const text: unknown = result?.data?.translations?.[0]?.translatedText;
      if (typeof text === "string" && text.trim() && text.length <= 4000)
        return { text, translated: true };
    }
  } catch {
    // Provider and key errors must not disclose credentials or interrupt the inbox.
  }
  return { text: input.text, translated: false };
}

/** Use verified customer language first, then the initial template's stored provider language. */
export function suggestedReplyLanguage(
  languageTag: string | null,
  languageSource: string | null,
  initialTemplate: string | null,
): string | null {
  if (
    languageTag &&
    (languageSource === "DETECTED" || languageSource === "CUSTOMER_EXPLICIT")
  )
    return languageTag;
  if (initialTemplate) {
    try {
      const template = JSON.parse(initialTemplate);
      if (
        template?.contract ===
          "moda.whatsapp.automated-template-parameters.v1" &&
        typeof template.languageCode === "string" &&
        /^[a-z]{2,3}(?:_[A-Z]{2})?$/.test(template.languageCode)
      )
        return template.languageCode.replace("_", "-");
    } catch {
      // Older messages can contain only a rendered body.
    }
  }
  return languageTag;
}
