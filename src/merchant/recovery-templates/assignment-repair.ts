import { Prisma, type PrismaClient } from "@prisma/client";
import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import { createTransactionMessagingSenderFactory } from "../../platform-configuration/composition.js";
import {
  assignOnePurpose,
  ONBOARDING_TEMPLATE_PURPOSES,
  type OnboardingTemplatePurpose,
  type RecoveryAssignmentShop,
} from "./publication.js";
import { recoveryTemplateFormat } from "./format.js";

type Options = {
  database: PrismaClient;
  environment: string;
  logger: StructuredLogger;
};

const DEFAULT_REPAIR_INTERVAL_MS = 300_000;

export function startRecoveryTemplateAssignmentRepair({
  database,
  environment,
  logger,
}: Options): () => Promise<void> {
  const sender = createTransactionMessagingSenderFactory({
    environment,
    logger,
  });
  const readSenderWaba = (tx: Prisma.TransactionClient) =>
    sender(tx).readMessagingSenderWabaId();

  let afterId: string | undefined;
  let closed = false;
  let pending: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let intervalMs = DEFAULT_REPAIR_INTERVAL_MS;

  const tick = async () => {
    const policy = await database.backgroundRuntimeConfig.findUnique({
      where: { id: "default" },
      select: {
        recoveryRepairIntervalSeconds: true,
        recoveryRepairShopBatchSize: true,
      },
    });
    if (!policy) return;
    intervalMs = Math.max(30, policy.recoveryRepairIntervalSeconds) * 1000;
    const limit = Math.max(1, policy.recoveryRepairShopBatchSize);
    const wabaId = await readSenderWaba(database);
    if (!/^\d{4,32}$/.test(wabaId))
      throw new Error("invalid_recovery_sender_waba");
    const defaults = await database.whatsAppRecoveryTemplateDefault.findMany({
      where: { wabaId, purpose: { in: [...ONBOARDING_TEMPLATE_PURPOSES] } },
      select: { purpose: true, format: true },
      orderBy: [{ format: "desc" }, { purpose: "asc" }],
    });
    if (defaults.length === 0 || closed) return;
    // Keep the baseline first regardless of the database's string ordering.
    defaults.sort(
      (a, b) => Number(b.format === "TEXT") - Number(a.format === "TEXT"),
    );
    const shops = await database.shop.findMany({
      where: {
        status: "ACTIVE",
        onboardingCompleted: true,
        ...(afterId === undefined ? {} : { id: { gt: afterId } }),
        OR: [
          { platform: "SHOPIFY" },
          {
            platform: "WOOCOMMERCE",
            wooCommerceInstallation: { status: "ACTIVE", revokedAt: null },
          },
        ],
      },
      orderBy: { id: "asc" },
      take: limit,
      select: {
        id: true,
        platform: true,
        wooCommerceInstallation: {
          select: { id: true, canonicalSiteUrl: true, credentialVersion: true },
        },
      },
    });
    if (shops.length === 0) {
      afterId = undefined;
      return;
    }
    const variants = await database.whatsAppTemplateVariant.findMany({
      where: {
        shopId: { in: shops.map(({ id }) => id) },
        providerAccountId: wabaId,
        purpose: { in: [...ONBOARDING_TEMPLATE_PURPOSES] },
        enabled: true,
        status: "APPROVED",
      },
      select: {
        shopId: true,
        purpose: true,
        metaRegistration: { select: { componentsSnapshot: true } },
      },
    });
    // A nonempty slot is left to the existing Admin review and publication flow.
    const occupied = new Set(
      variants.map(
        (variant) =>
          `${variant.shopId}:${variant.purpose}:${recoveryTemplateFormat(variant.metaRegistration?.componentsSnapshot)}`,
      ),
    );
    for (const shop of shops) {
      if (closed) return;
      const installation = shop.wooCommerceInstallation;
      const principal: RecoveryAssignmentShop | null =
        shop.platform === "SHOPIFY"
          ? { platform: "SHOPIFY", shopId: shop.id }
          : installation
            ? {
                shopId: shop.id,
                installationId: installation.id,
                canonicalSiteUrl: installation.canonicalSiteUrl,
                credentialVersion: installation.credentialVersion,
              }
            : null;
      if (principal)
        for (const { purpose, format } of defaults) {
          if (closed) return;
          if (format !== "TEXT" && format !== "IMAGE") continue;
          if (occupied.has(`${shop.id}:${purpose}:${format}`)) continue;
          try {
            const outcome = await database.$transaction(
              (tx) =>
                assignOnePurpose(
                  tx,
                  principal,
                  purpose as OnboardingTemplatePurpose,
                  wabaId,
                  format,
                  { environment, readSenderWaba },
                ),
              {
                isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
                maxWait: 300,
                timeout: 2_000,
              },
            );
            if (outcome === "ASSIGNED")
              logger.info("recovery.template_assignment.repaired", {
                shopId: shop.id,
                purpose,
                format,
              });
            if (
              outcome === "DEFAULT_NOT_APPLICABLE" ||
              outcome === "ASSIGNMENT_REVIEW_REQUIRED"
            ) {
              logger.warn("recovery.template_assignment.repair_blocked", {
                shopId: shop.id,
                purpose,
                format,
                outcome,
              });
            }
            if (
              outcome === "SHOP_INELIGIBLE" ||
              outcome === "SENDER_CONFIGURATION_UNAVAILABLE"
            )
              break;
          } catch (error) {
            logger.error("recovery.template_assignment.repair_failed", {
              shopId: shop.id,
              purpose,
              format,
              error,
            });
          }
        }
      afterId = shop.id;
    }
    if (shops.length < limit) afterId = undefined;
  };

  const schedule = (delay: number) => {
    if (closed) return;
    timer = setTimeout(() => {
      pending = tick()
        .catch((error) => {
          logger.error("recovery.template_assignment.sweep_failed", { error });
        })
        .finally(() => {
          pending = undefined;
          schedule(intervalMs);
        });
    }, delay);
    timer.unref();
  };
  schedule(intervalMs);

  return async () => {
    closed = true;
    clearTimeout(timer);
    await pending;
  };
}
