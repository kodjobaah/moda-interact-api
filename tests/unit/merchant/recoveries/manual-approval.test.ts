import assert from "node:assert/strict";
import test from "node:test";
import { Prisma } from "@prisma/client";
import { readManualApprovals } from "../../../../src/merchant/recoveries/manual-approval.js";

const checkout = {
  id: "recovery-1",
  detectedAt: new Date("2026-12-17T03:04:03Z"),
  amount: "49.00",
  currency: "GBP",
  lineItems: [{ title: "Beanie", quantity: 1 }],
};

function database(rows: object[]) {
  const queries: Prisma.Sql[] = [];
  return {
    queries,
    db: {
      async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
        const query = Prisma.sql(strings, ...values);
        queries.push(query);
        return query.sql.includes('FROM "commerce"."Shop"')
          ? [{ enabled: false }]
          : rows;
      },
    } as unknown as Parameters<typeof readManualApprovals>[0],
  };
}

test("keeps the original approval response shape for older plugins", async () => {
  const { db, queries } = database([checkout]);
  const result = await readManualApprovals(db, "shop-1", 1);
  assert.deepEqual(result?.items, [
    { id: checkout.id, detectedAt: checkout.detectedAt.toISOString(), amount: "49.00", currency: "GBP", titles: ["1 × Beanie"] },
  ]);
  assert.doesNotMatch(queries[1]!.sql, /"Customer"/);
});

test("projects only the requested checkout customer's name and email in the same shop", async () => {
  const { db, queries } = database([
    { ...checkout, customerId: "customer-1", firstName: " Alex ", lastName: "Taylor", email: " alex@example.invalid " },
    { ...checkout, id: "recovery-2", customerId: null, firstName: null, lastName: null, email: null },
  ]);
  const result = await readManualApprovals(db, "shop-1", 1, true);
  assert.deepEqual(result?.items.map((item) => item.customer), [
    { displayName: "Alex Taylor", email: "alex@example.invalid" },
    null,
  ]);
  assert.equal(Object.hasOwn(result!.items[0]!, "customerId"), false);
  assert.match(queries[1]!.sql, /c\."shopId" = r\."shopId"/);
  assert.match(queries[1]!.sql, /"checkoutContactSnapshot"->>'firstName'/);
  assert.doesNotMatch(queries[1]!.sql, /->>'phone'/);
  assert.equal(queries[1]!.values[0], "shop-1");
});

test("includes the captured checkout phone for plugins that request it", async () => {
  const customer = {
    customerId: "customer-1",
    firstName: "Alex",
    lastName: "Taylor",
    email: "alex@example.invalid",
  };
  const { db, queries } = database([
    { ...checkout, ...customer, phone: " +44 7700 900123 " },
    { ...checkout, ...customer, id: "recovery-2", phone: " " },
  ]);

  const result = await readManualApprovals(db, "shop-1", 1, true, true);

  assert.deepEqual(result?.items.map((item) => item.customer), [
    { displayName: "Alex Taylor", email: "alex@example.invalid", phone: "+44 7700 900123" },
    { displayName: "Alex Taylor", email: "alex@example.invalid", phone: null },
  ]);
  assert.equal(Object.hasOwn(result!.items[0]!, "phone"), false);
  assert.match(queries[1]!.sql, /"checkoutContactSnapshot"->>'phone'/);
  assert.match(queries[1]!.sql, /c\."shopId" = r\."shopId"/);
});
