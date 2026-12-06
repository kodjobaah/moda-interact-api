import assert from "node:assert/strict";
import test from "node:test";
import {
  allowedFollowUpChoice,
  choicesFromRows,
  validFollowUpRow,
  PROVIDER_APPROVAL_MAX_AGE_MS,
  type FollowUpRow,
} from "../../../../../src/merchant/conversations/messages/follow-up-catalogue.js";

const now = new Date("2026-10-26T09:00:00.000Z");
const shop = "woo-shop-one",
  waba = "123456789000";
function approved(overrides: Partial<FollowUpRow> = {}): FollowUpRow {
  return {
    variantId: "v1",
    components: [{ type: "BODY" }],
    shopId: shop,
    providerAccountId: waba,
    purpose: "FOLLOW_UP_NO_OFFER",
    languageTag: "en",
    name: "moda_follow_up",
    language: "en",
    variantProviderId: "meta-id",
    registrationId: "reg1",
    registrationWaba: waba,
    registrationName: "moda_follow_up",
    registrationLanguage: "en",
    registrationProviderId: "meta-id",
    category: "MARKETING",
    providerStatus: "APPROVED",
    submissionState: "CONFIRMED",
    failureCode: null,
    lastReconciledAt: new Date(now.getTime() - 1_000),
    driftDetectedAt: null,
    submittedHash: "a".repeat(64),
    observedHash: "a".repeat(64),
    observedCategory: "MARKETING",
    localeTag: "en",
    localeLanguage: "en",
    localeStatus: "REVIEWED",
    definitionKind: "META_RECOVERY",
    definitionPurpose: "FOLLOW_UP",
    definitionOffer: "NO_OFFER",
    definitionStatus: "PUBLISHED",
    definitionName: "moda_follow_up",
    definitionCategory: "MARKETING",
    publishedAt: new Date(now.getTime() - 100_000),
    retiredAt: null,
    ...overrides,
  };
}
test("approved registered, published NO_OFFER projected to minimal wire choice", () => {
  assert.equal(validFollowUpRow(approved(), shop, waba, now), true);
  assert.deepEqual(choicesFromRows([approved()], shop, waba, now), [
    { name: "moda_follow_up", language: "en" },
  ]);
  assert.equal(
    allowedFollowUpChoice(
      choicesFromRows([approved()], shop, waba, now),
      "moda_follow_up",
      "en",
    ),
    true,
  );
  assert.equal(
    allowedFollowUpChoice(
      choicesFromRows([approved()], shop, waba, now),
      "moda_follow_up",
      "fr",
    ),
    false,
  );
});
test("provider, definition, identity and freshness failures suppress unsafe choices", () => {
  const bad: Partial<FollowUpRow>[] = [
    { registrationId: null },
    { registrationWaba: "other" },
    { providerAccountId: "other" },
    { registrationName: "fake" },
    { registrationLanguage: "de" },
    { registrationProviderId: "other-id" },
    { variantProviderId: null },
    { providerStatus: "REJECTED" },
    { providerStatus: "UNKNOWN" },
    { providerStatus: "PAUSED" },
    { submissionState: "READY_TO_SUBMIT" },
    { failureCode: "RECONCILE_ERROR" },
    { driftDetectedAt: now },
    { observedHash: "b".repeat(64) },
    { observedCategory: "UTILITY" },
    { lastReconciledAt: null },
    {
      lastReconciledAt: new Date(
        now.getTime() - PROVIDER_APPROVAL_MAX_AGE_MS - 1,
      ),
    },
    { lastReconciledAt: new Date(now.getTime() + 1) },
    { localeStatus: "PENDING" },
    { localeTag: "de" },
    { localeLanguage: "de" },
    { definitionKind: "EXTERNAL" },
    { definitionPurpose: "INITIAL" },
    { definitionOffer: "CODE_OFFER" },
    { definitionStatus: "DRAFT" },
    { publishedAt: null },
    { retiredAt: now },
    { definitionCategory: "UTILITY" },
    { definitionName: "other" },
    { name: "Invalid Name" },
    { language: "fr-FR" },
    { submittedHash: "invalid" },
  ];
  for (const change of bad) {
    assert.deepEqual(
      choicesFromRows([approved(change)], shop, waba, now),
      [],
      JSON.stringify(change),
    );
  }
});
test("duplicate provider identities and unverified positive offers are excluded", () => {
  const variant = approved();
  assert.deepEqual(
    choicesFromRows([variant, approved({ variantId: "v2" })], shop, waba, now),
    [],
  );
  assert.deepEqual(
    choicesFromRows(
      [
        variant,
        approved({
          variantId: "v2",
          languageTag: "fr",
          localeTag: "fr",
          language: "en",
          localeLanguage: "en",
          registrationLanguage: "en",
        }),
      ],
      shop,
      waba,
      now,
    ),
    [],
  );
  assert.deepEqual(
    choicesFromRows(
      [
        approved({
          purpose: "FOLLOW_UP_CODE_OFFER",
          definitionOffer: "CODE_OFFER",
        }),
      ],
      shop,
      waba,
      now,
    ),
    [],
  );
  assert.deepEqual(
    choicesFromRows(
      [
        approved({
          purpose: "FOLLOW_UP_AUTOMATIC_OFFER",
          definitionOffer: "AUTOMATIC_OFFER",
        }),
      ],
      shop,
      waba,
      now,
    ),
    [],
  );
  assert.deepEqual(
    choicesFromRows(Array(301).fill(variant), shop, waba, now),
    [],
  );
});
test("multiple valid supported language choices return ordered safe strings", () => {
  const fr = approved({
    variantId: "vfr",
    languageTag: "fr",
    localeTag: "fr",
    language: "fr",
    localeLanguage: "fr",
    registrationLanguage: "fr",
    registrationId: "rfr",
    name: "moda_follow_up_fr",
    registrationName: "moda_follow_up_fr",
    definitionName: "moda_follow_up_fr",
  });
  assert.deepEqual(choicesFromRows([fr, approved()], shop, waba, now), [
    { name: "moda_follow_up", language: "en" },
    { name: "moda_follow_up_fr", language: "fr" },
  ]);
});

test("confirmed offer presentation selects named or neutral without changing the coupon setting", () => {
  const neutral = approved({
    purpose: "FOLLOW_UP_CODE_OFFER",
    definitionOffer: "CODE_OFFER",
    bindings: { body: [{ variable: "shop.name" }, { variable: "offer.code" }] },
  });
  const named = approved({
    ...neutral,
    variantId: "named",
    name: "named_follow_up",
    registrationName: "named_follow_up",
    definitionName: "named_follow_up",
    bindings: {
      body: [{ variable: "customer.firstName" }, { variable: "offer.code" }],
    },
  });
  const rows = [approved(), neutral, named];
  assert.deepEqual(
    choicesFromRows(rows, shop, waba, now, {
      purpose: "FOLLOW_UP_CODE_OFFER",
      hasName: true,
    }),
    [{ name: "named_follow_up", language: "en" }],
  );
  assert.deepEqual(
    choicesFromRows(rows, shop, waba, now, {
      purpose: "FOLLOW_UP_CODE_OFFER",
      hasName: false,
    }),
    [{ name: "moda_follow_up", language: "en" }],
  );
  assert.deepEqual(
    choicesFromRows([named], shop, waba, now, {
      purpose: "FOLLOW_UP_CODE_OFFER",
      hasName: false,
    }),
    [],
  );
  assert.deepEqual(
    choicesFromRows([named, named], shop, waba, now, {
      purpose: "FOLLOW_UP_CODE_OFFER",
      hasName: true,
    }),
    [],
  );
});

test("prefers the image assignment when an approved text fallback coexists", () => {
  const text = approved({ components: [{ type: "BODY" }] });
  const logo = approved({
    variantId: "logo",
    name: "logo_follow_up",
    registrationName: "logo_follow_up",
    definitionName: "logo_follow_up",
    components: [{ type: "HEADER", format: "IMAGE" }],
  });
  assert.deepEqual(
    choicesFromRows([text, logo], shop, waba, now, {
      purpose: "FOLLOW_UP_NO_OFFER",
      hasName: false,
    }),
    [{ name: "logo_follow_up", language: "en" }],
  );
});

test("a paused or drifted image leaves the independently approved text choice available", () => {
  const text = approved({ components: [{ type: "BODY" }] });
  const image = approved({
    variantId: "image",
    name: "image_follow_up",
    registrationName: "image_follow_up",
    definitionName: "image_follow_up",
    components: [{ type: "HEADER", format: "IMAGE" }],
  });
  for (const unusableImage of [
    { ...image, providerStatus: "PAUSED" },
    { ...image, observedHash: "b".repeat(64) },
    { ...image, bindings: { body: [{ variable: "customer.firstName" }] } },
  ]) {
    const choices = choicesFromRows([unusableImage, text], shop, waba, now);
    assert.deepEqual(choices, [{ name: text.name, language: text.language }]);
    assert.equal(
      allowedFollowUpChoice(choices, image.name, image.language),
      false,
    );
  }

  const invalidImage = { ...image, providerStatus: "PAUSED" };
  const duplicateText = { ...text, variantId: "another-text" };
  const document = approved({
    components: [{ type: "HEADER", format: "DOCUMENT" }],
  });
  assert.deepEqual(
    choicesFromRows([invalidImage, text, duplicateText], shop, waba, now),
    [],
  );
  assert.deepEqual(
    choicesFromRows([invalidImage, document], shop, waba, now),
    [],
  );
  assert.deepEqual(
    choicesFromRows(
      [image, { ...image, variantId: "second-image" }, text],
      shop,
      waba,
      now,
    ),
    [{ name: text.name, language: text.language }],
  );
});

test("lists distinct verified choices in the same locale and format in stable order", () => {
  const image = (name: string) =>
    approved({
      variantId: name,
      name,
      registrationName: name,
      definitionName: name,
      components: [{ type: "HEADER", format: "IMAGE" }],
    });
  const rows = [image("z_image"), approved(), image("a_image")];
  for (const current of [rows, [...rows].reverse()]) {
    const choices = choicesFromRows(current, shop, waba, now);
    assert.deepEqual(choices, [
      { name: "a_image", language: "en" },
      { name: "z_image", language: "en" },
    ]);
    assert.equal(allowedFollowUpChoice(choices, "z_image", "en"), true);
  }
});
