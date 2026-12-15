import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { parseDetailNavigation } from "../../../../../src/merchant/recoveries/detail/cursor.js";
import {
  readMessagePage,
  readRelatedPage,
} from "../../../../../src/merchant/recoveries/detail/pages.js";

function makeRows(count: number) {
  return Array.from({ length: count }, (_, n) => ({
    id: `item_${String(n).padStart(4, "0")}`,
    createdAt: new Date(Date.UTC(2026, 9, 1, 0, Math.floor(n / 2))),
    detectedAt: new Date(Date.UTC(2026, 9, 1, 0, Math.floor(n / 2))),
    status: "COMPLETED",
    direction: n % 2 ? "INBOUND" : "OUTBOUND",
    senderType: n % 2 ? "CUSTOMER" : "AGENT",
    contentType: "TEXT",
    content: `Message ${n}`,
    dispatchProviderAccountId: null as string | null,
    transcriptionStatus: "NOT_REQUIRED",
    sentAt: null,
    deliveredAt: null,
    readAt: null,
    totalPrice: { toString: () => String(n + 1) },
    currency: "GBP",
  }));
}

/** Minimal query evaluator matching the keyset predicates produced by the readers. */
function execute(
  rows: ReturnType<typeof makeRows>,
  where: Record<string, unknown>,
  dateKey: "createdAt" | "detectedAt",
) {
  const or = where.OR as Array<Record<string, unknown>> | undefined;
  if (!or) return rows;
  return rows.filter((row) =>
    or.some((branch) => {
      const date = branch[dateKey];
      const value = row[dateKey].getTime();
      if (date instanceof Date)
        return (
          value === date.getTime() &&
          compare(row.id, branch.id as Record<string, string>)
        );
      const bounds = date as Record<string, Date>;
      if (bounds.lt) return value < bounds.lt.getTime();
      assert.ok(bounds.gt, "Expected a greater-than timestamp boundary");
      return value > bounds.gt.getTime();
    }),
  );
}
function compare(id: string, bound: Record<string, string>) {
  if (bound.lt) return id < bound.lt;
  assert.ok(bound.gt, "Expected a greater-than identifier boundary");
  return id > bound.gt;
}
function mockTx(
  rows: ReturnType<typeof makeRows>,
  findTemplates?: (query: { where: unknown }) => Promise<unknown[]>,
) {
  const find = async (query: {
    where: Record<string, unknown>;
    orderBy: Array<Record<string, string>>;
    take: number;
  }) => {
    const key = "createdAt" in query.orderBy[0]! ? "createdAt" : "detectedAt";
    const descending = query.orderBy[0]![key] === "desc";
    return execute(rows, query.where, key)
      .sort((a, b) => {
        const difference =
          a[key].getTime() - b[key].getTime() || a.id.localeCompare(b.id);
        return descending ? -difference : difference;
      })
      .slice(0, query.take);
  };
  const count = async (query: { where: Record<string, unknown> }) => {
    const key = "conversationId" in query.where ? "createdAt" : "detectedAt";
    return execute(rows, query.where, key).length;
  };
  const findFirst = async (query: { where: Record<string, unknown> }) => {
    const key = "conversationId" in query.where ? "createdAt" : "detectedAt";
    const row = execute(rows, query.where, key)[0];
    return row ? { id: row.id } : null;
  };
  return {
    $queryRaw: async () => [],
    conversationMessage: { findMany: find, findFirst, count },
    checkoutRecovery: { findMany: find, findFirst, count },
    whatsAppTemplateMetaRegistration: { findMany: findTemplates },
  } as never;
}

test("50-item chronological pages have stable cursors across identical timestamps", async () => {
  const tx = mockTx(makeRows(105));
  const first = await readMessagePage(tx, "shop", "rec", "conv", {
    direction: "first",
    boundary: null,
  });
  assert.equal(first.items.length, 50);
  assert.equal(first.items[0]?.moderationStatus, "PENDING");
  assert.equal(first.items[0]?.moderationReasonCode, null);
  assert.equal(first.previousCursor, null);
  assert.ok(first.nextCursor);
  const next = await readMessagePage(
    tx,
    "shop",
    "rec",
    "conv",
    parseDetailNavigation(
      "shop",
      "rec",
      "messages",
      new URLSearchParams({ cursor: first.nextCursor! }),
    ),
  );
  assert.equal(next.items.length, 50);
  assert.ok(next.nextCursor);
  assert.ok(next.previousCursor);
  const last = await readMessagePage(
    tx,
    "shop",
    "rec",
    "conv",
    parseDetailNavigation(
      "shop",
      "rec",
      "messages",
      new URLSearchParams({ cursor: next.nextCursor! }),
    ),
  );
  assert.equal(last.items.length, 5);
  assert.equal(last.nextCursor, null);
  const allIds = [...first.items, ...next.items, ...last.items].map(
    (row) => row.id,
  );
  assert.equal(new Set(allIds).size, 105);
  const backwards = await readMessagePage(
    tx,
    "shop",
    "rec",
    "conv",
    parseDetailNavigation(
      "shop",
      "rec",
      "messages",
      new URLSearchParams({ cursor: last.previousCursor! }),
    ),
  );
  assert.deepEqual(
    backwards.items.map((row) => row.id),
    next.items.map((row) => row.id),
  );
});

test("latest window shows most recent 50, with older-page navigation", async () => {
  const tx = mockTx(makeRows(105));
  const latest = await readMessagePage(tx, "shop", "rec", "conv", {
    direction: "latest",
    boundary: null,
  });
  assert.equal(latest.items.length, 50);
  assert.equal(latest.nextCursor, null);
  assert.ok(latest.previousCursor);
  assert.equal(latest.items[49]?.id, "item_0104");
});

test("related recoveries use independent five-item newest-first pages", async () => {
  const tx = mockTx(makeRows(12));
  const first = await readRelatedPage(tx, "shop", "rec", "customer", {
    direction: "first",
    boundary: null,
  });
  assert.equal(first.items.length, 5);
  assert.ok(first.nextCursor);
  assert.equal(first.previousCursor, null);
  const next = await readRelatedPage(
    tx,
    "shop",
    "rec",
    "customer",
    parseDetailNavigation(
      "shop",
      "rec",
      "related",
      new URLSearchParams({ cursor: first.nextCursor! }),
    ),
  );
  const last = await readRelatedPage(
    tx,
    "shop",
    "rec",
    "customer",
    parseDetailNavigation(
      "shop",
      "rec",
      "related",
      new URLSearchParams({ cursor: next.nextCursor! }),
    ),
  );
  assert.equal(last.items.length, 2);
  assert.equal(last.nextCursor, null);
  assert.equal(
    new Set([...first.items, ...next.items, ...last.items].map((row) => row.id))
      .size,
    12,
  );
  const back = await readRelatedPage(
    tx,
    "shop",
    "rec",
    "customer",
    parseDetailNavigation(
      "shop",
      "rec",
      "related",
      new URLSearchParams({ cursor: last.previousCursor! }),
    ),
  );
  assert.deepEqual(
    back.items.map((row) => row.id),
    next.items.map((row) => row.id),
  );
});

test("failed outreach displays the localized message from its recorded dispatch", async () => {
  const rows = makeRows(5);
  const identity = {
    wabaId: "account",
    providerTemplateName: "recovery",
    providerLanguageCode: "en_GB",
  };
  const content = JSON.stringify({
    contract: "moda.whatsapp.automated-template-parameters.v1",
    templateName: identity.providerTemplateName,
    languageCode: identity.providerLanguageCode,
    bodyParameters: ["1 × Snowboard", "https://demo.example/checkout"],
    textHeader: "Demo Store",
  });
  Object.assign(rows[0]!, {
    content,
    status: "FAILED",
    dispatchProviderAccountId: "account",
  });
  rows[1]!.content = content;
  Object.assign(rows[2]!, {
    content,
    dispatchProviderAccountId: "another-account",
  });
  Object.assign(rows[4]!, { content, dispatchProviderAccountId: "account" });
  Object.assign(rows[4]!, {
    content: JSON.stringify({ ...JSON.parse(content), textHeader: null }),
  });

  let queries = 0;
  const tx = mockTx(rows, async ({ where }) => {
    queries += 1;
    assert.deepEqual(where, {
      OR: [identity, { ...identity, wabaId: "another-account" }],
    });
    return [
      {
        ...identity,
        componentsSnapshot: [
          { type: "HEADER", format: "TEXT", text: "From {{1}}" },
          { type: "BODY", text: "Still interested in {{1}}?\nResume at {{2}}" },
          { type: "FOOTER", text: "Reply STOP to opt out." },
          {
            type: "BUTTONS",
            buttons: [{ type: "URL", text: "Resume checkout" }],
          },
        ],
      },
    ];
  });
  const page = await readMessagePage(tx, "shop", "rec", "conv", {
    direction: "first",
    boundary: null,
  });
  assert.equal(queries, 1);
  assert.equal(page.items[0]?.delivery?.status, "FAILED");
  assert.equal(
    page.items[0]?.content.text,
    "From Demo Store\nStill interested in 1 × Snowboard?\nResume at https://demo.example/checkout\nReply STOP to opt out.\nResume checkout",
  );
  assert.equal(page.items[1]?.content.text, content);
  assert.equal(page.items[2]?.content.text, null);
  assert.equal(page.items[3]?.content.text, "Message 3");
  assert.equal(
    page.items[4]?.content.text,
    "Still interested in 1 × Snowboard?\nResume at https://demo.example/checkout\nReply STOP to opt out.\nResume checkout",
  );
});

test("WooCommerce opt-in returns the sent composite and rendered components", async () => {
  const rows = makeRows(1);
  const hash = "a".repeat(64);
  const tenant = createHash("sha256").update("shop").digest("hex");
  const origin = "https://media.example.com";
  const objectKey = `outreach-composites/v1/woocommerce/store.example.com-shop~20one/2026/12/07/attempt/${tenant}/${hash}/${hash}.jpg`;
  Object.assign(rows[0]!, {
    dispatchProviderAccountId: "account",
    content: JSON.stringify({
      contract: "moda.whatsapp.automated-template-parameters.v1",
      templateName: "recovery",
      languageCode: "en",
      templateContentHash: hash,
      imageHeader: "READY_DERIVATIVE",
      outreachCompositeMedia: { origin, objectKey },
      outreachCompositeIdentity: hash,
      outreachCompositeContent: hash,
      bodyParameters: ["Snowboard"],
      dynamicUrlButton: { index: 0, text: "checkout-1" },
    }),
  });
  const tx = mockTx(rows, async () => [
    {
      wabaId: "account",
      providerTemplateName: "recovery",
      providerLanguageCode: "en",
      submittedContentHash: hash,
      componentsSnapshot: [
        { type: "HEADER", format: "IMAGE" },
        { type: "BODY", text: "Your {{1}} is waiting." },
        { type: "FOOTER", text: "Reply STOP to opt out." },
        {
          type: "BUTTONS",
          buttons: [
            {
              type: "URL",
              text: "Resume",
              url: "https://store.example.com/{{1}}",
            },
          ],
        },
      ],
    },
  ]);
  const nav = { direction: "first", boundary: null } as const;
  const legacy = await readMessagePage(tx, "shop", "rec", "conv", nav);
  assert.equal(Object.hasOwn(legacy.items[0]!.content, "template"), false);
  const page = await readMessagePage(tx, "shop", "rec", "conv", nav, true);
  assert.deepEqual(page.items[0]?.content.template, {
    headerText: null,
    imageUrl: `${origin}/${objectKey}`,
    body: "Your Snowboard is waiting.",
    footer: "Reply STOP to opt out.",
    buttons: [{ label: "Resume", url: "https://store.example.com/checkout-1" }],
  });
  const other = await readMessagePage(tx, "other", "rec", "conv", nav, true);
  assert.equal(other.items[0]?.content.template?.imageUrl, null);
});

test("offers recorded message parts only to clients that request media", async () => {
  const [row] = makeRows(1);
  const productId = "snowboard";
  const variantId = null;
  const hash = (value: string) =>
    createHash("sha256").update(value).digest("hex");
  const contentSha256 = "a".repeat(64);
  const objectKey = `conversation-products/v1/${hash("shop")}/${hash(JSON.stringify({ productId, variantId }))}/${contentSha256}.jpg`;
  const publicUrl = `https://media.example.com/${objectKey}`;
  const image = {
    shopId: "shop",
    productId,
    variantId,
    objectKey,
    contentSha256,
    publicUrl,
  };
  const tx = mockTx([
    Object.assign(row!, {
      deliveryParts: [
        {
          ordinal: 0,
          state: "DELIVERED",
          payload: { kind: "IMAGE", body: "Original caption", image },
          deliveredAt: new Date("2026-10-01T00:00:00Z"),
        },
        {
          ordinal: 1,
          state: "FAILED",
          payload: { kind: "TEXT", body: "Failed send" },
        },
      ],
    }),
  ]);
  const nav = { direction: "latest", boundary: null } as const;
  const old = await readMessagePage(tx, "shop", "rec", "conv", nav, true);
  assert.equal(old.items[0]?.content.parts, undefined);
  const page = await readMessagePage(
    tx,
    "shop",
    "rec",
    "conv",
    nav,
    true,
    true,
  );
  assert.deepEqual(page.items[0]?.content.parts, [
    {
      ordinal: 0,
      state: "DELIVERED",
      body: "Original caption",
      imageUrl: publicUrl,
      hasImage: true,
      sentAt: null,
      deliveredAt: "2026-10-01T00:00:00.000Z",
      readAt: null,
    },
    {
      ordinal: 1,
      state: "FAILED",
      body: "Failed send",
      imageUrl: null,
      hasImage: false,
      sentAt: null,
      deliveredAt: null,
      readAt: null,
    },
  ]);
  const foreign = await readMessagePage(
    tx,
    "other",
    "rec",
    "conv",
    nav,
    true,
    true,
  );
  assert.equal(foreign.items[0]?.content.parts?.[0]?.imageUrl, null);
});
