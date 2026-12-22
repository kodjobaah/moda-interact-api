import type { PrismaClient } from "@prisma/client";

const locales = new Set([
  "cs",
  "da",
  "de",
  "en",
  "es",
  "fi",
  "fr",
  "it",
  "ja",
  "ko",
  "nb",
  "nl",
  "pl",
  "pt-BR",
  "pt-PT",
  "sv",
  "th",
  "tr",
  "zh-Hans",
  "zh-Hant",
]);

export function isPublicPricingLocale(locale: string): boolean {
  return locales.has(locale);
}

export async function readPublicPricingCatalogue(
  database: Pick<PrismaClient, "$transaction">,
  locale: string,
) {
  const plans = await database.$transaction(
    (transaction) =>
      transaction.merchantPricingPlan.findMany({
        where: { isActive: true, publicationStatus: "READY" },
        orderBy: { cataloguePosition: "asc" },
        select: {
          displayName: true,
          planKind: true,
          featured: true,
          recurringAmountMinor: true,
          currency: true,
          includedRecoveryCredits: true,
          allowancePeriod: true,
          translations: {
            where: { locale },
            select: { merchantDescription: true },
          },
          highlights: {
            orderBy: { position: "asc" },
            select: {
              translations: {
                where: { locale },
                select: { merchantTitle: true, merchantDescription: true },
              },
            },
          },
          usageEvents: {
            where: {
              pricingMode: "FIXED",
              creditsGrantedPerUnit: { gt: 0 },
              fixedUnitAmountMinor: { gt: 0 },
            },
            orderBy: { position: "asc" },
            select: {
              creditsGrantedPerUnit: true,
              fixedUnitAmountMinor: true,
              currency: true,
            },
          },
        },
      }),
    { isolationLevel: "RepeatableRead" },
  );

  if (plans.length === 0) throw new Error("No published pricing plans");

  return {
    schemaVersion: 1,
    locale,
    plans: plans.map(({ translations, highlights, usageEvents, ...plan }) => {
      const description = translations[0]?.merchantDescription.trim();
      if (!description) throw new Error("Missing published plan translation");
      return {
        ...plan,
        description,
        highlights: highlights.map(({ translations }) => {
          const title = translations[0]?.merchantTitle.trim();
          const description = translations[0]?.merchantDescription.trim();
          if (!title || !description)
            throw new Error("Missing published plan highlight translation");
          return { title, description };
        }),
        topUps: usageEvents.flatMap((event) =>
          event.fixedUnitAmountMinor !== null &&
          event.currency === plan.currency
            ? [
                {
                  credits: event.creditsGrantedPerUnit,
                  amountMinor: event.fixedUnitAmountMinor,
                  currency: event.currency,
                },
              ]
            : [],
        ),
      };
    }),
  };
}
