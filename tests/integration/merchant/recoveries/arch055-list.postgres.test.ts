import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { PrismaClient } from "@prisma/client";
import { MerchantRecoveryListService } from "../../../../src/merchant/recoveries/list.service.js";

const databaseUrl = process.env.WOO_INSTALLATION_TEST_DATABASE_URL;

test(
  "Woo manual approval displays the recovery cycle's checkout contact",
  { skip: !databaseUrl },
  async () => {
    assert.ok(databaseUrl);
    const db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    let shopId: string | undefined;
    try {
      const shop = await db.shop.create({
        data: {
          domain: `https://woo-${randomUUID()}.invalid`,
          platform: "WOOCOMMERCE",
          status: "ACTIVE",
          manualRecoveryApproval: true,
        },
      });
      shopId = shop.id;
      const customer = await db.customer.create({
        data: {
          shopId,
          firstName: "Dario",
          email: "dario@example.invalid",
          phone: "+447700900123",
        },
      });
      const now = new Date("2026-12-25T16:31:04Z");
      const baseRecovery = {
        shopId,
        customerId: customer.id,
        lastExternalActivityAt: now,
        manualApprovalRequestedAt: now,
      };
      const legacy = await db.checkoutRecovery.create({
        data: { ...baseRecovery, checkoutToken: randomUUID() },
      });
      const current = await db.checkoutRecovery.create({
        data: {
          ...baseRecovery,
          checkoutToken: randomUUID(),
          checkoutContactSnapshot: {
            firstName: "Henry",
            lastName: "Test",
            email: "henry@example.invalid",
            phone: "+447700900456",
          },
        },
      });
      const service = new MerchantRecoveryListService(db);
      const approvals = await service.manualApprovals(shopId, 1, true, true);
      assert.deepEqual(
        approvals?.items.find((item) => item.id === current.id)?.customer,
        {
          displayName: "Henry Test",
          email: "henry@example.invalid",
          phone: "+447700900456",
        },
      );
      assert.deepEqual(
        approvals?.items.find((item) => item.id === legacy.id)?.customer,
        {
          displayName: null,
          email: null,
          phone: null,
        },
      );
      const noPhone = await service.manualApprovals(shopId, 1, true);
      assert.deepEqual(
        noPhone?.items.find((item) => item.id === current.id)?.customer,
        { displayName: "Henry Test", email: "henry@example.invalid" },
      );
    } finally {
      if (shopId) await db.shop.delete({ where: { id: shopId } });
      await db.$disconnect();
    }
  },
);

test(
  "ARCH-055 recovery list skips empty pages and distinguishes pre-send history from delivery",
  { skip: !databaseUrl },
  async () => {
    assert.ok(databaseUrl);
    const statements: string[] = [];
    const db = new PrismaClient({
      datasources: { db: { url: databaseUrl } },
      log: [{ emit: "event", level: "query" }],
    });
    db.$on("query", (event) => statements.push(event.query));
    const id = () => randomUUID();
    const shopIds: string[] = [];
    try {
      const shop = await db.shop.create({
        data: {
          domain: `https://woo-${id()}.invalid`,
          platform: "WOOCOMMERCE",
          status: "ACTIVE",
        },
      });
      shopIds.push(shop.id);
      const installation = await db.wooCommerceInstallation.create({
        data: {
          shopId: shop.id,
          canonicalSiteUrl: shop.domain,
          credentialDigest: Uint8Array.from(
            createHash("sha256").update(id()).digest(),
          ),
        },
      });
      const principal = {
        shopId: shop.id,
        canonicalSiteUrl: shop.domain,
        installationId: installation.id,
        credentialVersion: installation.credentialVersion,
      };
      const detectedAt = new Date("2026-11-01T12:00:00.000Z");
      const baseRecovery = {
        shopId: shop.id,
        detectedAt,
        lastExternalActivityAt: detectedAt,
      };
      await db.checkoutRecovery.createMany({
        data: [
          { ...baseRecovery, checkoutToken: id(), status: "DETECTED" },
          { ...baseRecovery, checkoutToken: id(), status: "EXPIRED" },
        ],
      });
      statements.length = 0;
      const result = await new MerchantRecoveryListService(
        db,
        () => new Date("2026-11-02T12:00:00.000Z"),
      ).read(
        principal,
        new URLSearchParams({
          from: "2026-11-01",
          to: "2026-11-02",
          page: "3",
        }),
      );
      assert.equal(result.total, 0);
      assert.equal(result.page, 1);
      assert.equal(result.totalPages, 1);
      assert.deepEqual(result.items, []);
      const recoveryStatements = statements.filter((query) =>
        query.includes('"CheckoutRecovery"'),
      );
      assert.equal(recoveryStatements.length, 1);
      assert.match(recoveryStatements[0]!, /COUNT\s*\(/i);

      const contacted = await db.checkoutRecovery.create({
        data: {
          ...baseRecovery,
          checkoutToken: id(),
          status: "COMPLETED",
          messageSentAt: detectedAt,
        },
      });
      const afterSend = await new MerchantRecoveryListService(
        db,
        () => new Date("2026-11-02T12:00:00.000Z"),
      ).read(principal, new URLSearchParams("page=3"));
      assert.equal(afterSend.total, 1);
      assert.equal(afterSend.page, 1);
      assert.deepEqual(
        afterSend.items.map(({ id }) => id),
        [contacted.id],
      );

      // A return to checkout, including an admin test, says nothing about delivery.
      await db.checkoutRecovery.update({
        where: { id: contacted.id },
        data: { status: "CANCELLED" },
      });
      await db.checkoutRecoveryStatusHistory.create({
        data: {
          checkoutRecoveryId: contacted.id,
          fromStatus: "MESSAGE_SENT",
          toStatus: "CANCELLED",
          reason: "CHECKOUT_RESUMED",
          source: "woocommerce.checkout",
        },
      });
      const conversation = await db.conversation.create({
        data: { checkoutRecoveryId: contacted.id, type: "RECOVERY" },
      });
      const accepted = await db.conversationMessage.create({
        data: {
          conversationId: conversation.id,
          direction: "OUTBOUND",
          senderType: "AUTOMATION",
          status: "SENT",
          providerMessageId: id(),
          sentAt: detectedAt,
          content: "Recovery reminder",
        },
      });
      await db.recoveryOutreachAttempt.create({
        data: {
          checkoutRecoveryId: contacted.id,
          sequence: 1,
          trigger: "INITIAL",
          status: "CANCELLED",
          configuredOfferMode: "NONE",
          recipient: "447700900123",
          outboundMessageId: accepted.id,
          sentAt: detectedAt,
        },
      });
      await db.conversationMessage.create({
        data: {
          conversationId: conversation.id,
          direction: "OUTBOUND",
          senderType: "HUMAN",
          status: "DELIVERED",
          providerMessageId: id(),
          sentAt: detectedAt,
          deliveredAt: detectedAt,
          content: "A separate merchant reply",
        },
      });
      const service = new MerchantRecoveryListService(
        db,
        () => new Date("2026-11-02T12:00:00.000Z"),
      );
      const visibleIds = async (delivery: "confirmed" | "failed") =>
        (
          await service.read(principal, new URLSearchParams({ delivery }))
        ).items.map(({ id }) => id);
      assert.deepEqual(await visibleIds("confirmed"), []);
      assert.deepEqual(await visibleIds("failed"), []);
      await db.conversationMessage.update({
        where: { id: accepted.id },
        data: {
          status: "FAILED",
          failedAt: detectedAt,
          providerFailureCode: "131049",
        },
      });
      assert.deepEqual(await visibleIds("confirmed"), []);
      assert.deepEqual(await visibleIds("failed"), [contacted.id]);

      const cancelled = await db.checkoutRecovery.create({
        data: { ...baseRecovery, checkoutToken: id(), status: "CANCELLED" },
      });
      const resumed = await db.checkoutRecovery.create({
        data: { ...baseRecovery, checkoutToken: id(), status: "CANCELLED" },
      });
      await db.checkoutRecoveryStatusHistory.create({
        data: {
          checkoutRecoveryId: resumed.id,
          fromStatus: "DETECTED",
          toStatus: "CANCELLED",
          reason: "CHECKOUT_RESUMED",
          source: "woocommerce.checkout",
        },
      });
      const unsentConversation = await db.conversation.create({
        data: { checkoutRecoveryId: resumed.id, type: "RECOVERY" },
      });
      await db.conversationMessage.create({
        data: {
          conversationId: unsentConversation.id,
          direction: "OUTBOUND",
          senderType: "AUTOMATION",
          status: "PENDING",
          content: "Prepared reminder",
        },
      });
      const history = await service.read(
        principal,
        new URLSearchParams("delivery=history"),
        false,
        true,
      );
      assert.equal(history.total, 2);
      assert.deepEqual(
        new Map(
          history.items.map(({ id, cancellationReason }) => [
            id,
            cancellationReason,
          ]),
        ),
        new Map([
          [cancelled.id, undefined],
          [resumed.id, "CHECKOUT_RESUMED"],
        ]),
      );
      assert.deepEqual(
        (
          await service.read(
            principal,
            new URLSearchParams("delivery=history&status=ongoing"),
          )
        ).items,
        [],
      );

      await db.conversationMessage.update({
        where: { id: accepted.id },
        data: { status: "READ", deliveredAt: detectedAt, readAt: detectedAt },
      });
      assert.deepEqual(await visibleIds("confirmed"), [contacted.id]);
      assert.deepEqual(await visibleIds("failed"), []);
    } finally {
      if (shopIds.length)
        await db.shop.deleteMany({ where: { id: { in: shopIds } } });
      await db.$disconnect();
    }
  },
);
