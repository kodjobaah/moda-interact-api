import {
  MerchantSupportMessageKind,
  MerchantSupportMessageState,
  type PrismaClient,
} from "@prisma/client";
import type { WooInstallationPrincipal } from "../../auth/woo-installation/principal.js";
import { isClosedObject } from "../../platform-configuration/contracts.js";
import {
  ApiPlatformConfigurationError,
  configurationError,
} from "../../platform-configuration/errors.js";
import { readApiPlatformConfiguration } from "../../platform-configuration/repository.js";

const KEY = "woocommerce.recoveryUrlPolicy";
export const WOO_RECOVERY_URL_BLOCKED = "WOO_RECOVERY_URL_BLOCKED";

function parseHostList(input: unknown): string[] {
  if (input === null || input === undefined) return [];
  if (typeof input !== "string" || input.length > 4096)
    return configurationError(KEY, "INVALID_VALUE");
  const hosts = input.split(",").map((host) => host.trim().toLowerCase());
  if (hosts.length === 1 && hosts[0] === "") return [];
  if (
    hosts.some(
      (host) =>
        host.length > 253 ||
        !host.includes(".") ||
        !host.split(".").every((label) =>
          /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
        ),
    )
  )
    return configurationError(KEY, "INVALID_VALUE");
  return hosts;
}

export function wooRecoveryUrlBlocked(value: unknown, canonicalSiteUrl: string) {
  if (
    (!isClosedObject(value, ["enabled"]) &&
      !isClosedObject(value, ["enabled", "blockedHostSuffixes"]) &&
      !isClosedObject(value, ["enabled", "allowedHosts"]) &&
      !isClosedObject(value, ["enabled", "blockedHostSuffixes", "allowedHosts"])) ||
    typeof value.enabled !== "boolean"
  )
    return configurationError(KEY, "INVALID_VALUE");
  const blocked = parseHostList(value.blockedHostSuffixes);
  const allowed = parseHostList(value.allowedHosts);
  if (!value.enabled) return false;
  const hostname = new URL(canonicalSiteUrl).hostname.toLowerCase().replace(/\.$/, "");
  return (
    !allowed.includes(hostname) &&
    blocked.some((suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`))
  );
}

export function createWooRecoveryUrlPolicy(
  database: Pick<PrismaClient, "platformConfiguration" | "$transaction">,
  environment: string,
) {
  return async (principal: WooInstallationPrincipal): Promise<boolean> => {
    const row = await readApiPlatformConfiguration(database, environment, KEY).catch(
      (error: unknown) => {
        if (error instanceof ApiPlatformConfigurationError && error.code === "MISSING")
          return null;
        throw error;
      },
    );
    if (!row || !wooRecoveryUrlBlocked(row.value, principal.canonicalSiteUrl))
      return false;

    const availableAt = new Date();
    await database.$transaction(async (tx) => {
      await tx.merchantSupportThread.createMany({
        data: [{ shopId: principal.shopId }],
        skipDuplicates: true,
      });
      const thread = await tx.merchantSupportThread.findUniqueOrThrow({
        where: { shopId: principal.shopId },
        select: { id: true },
      });
      const notice = await tx.merchantSupportMessage.createMany({
        skipDuplicates: true,
        data: [{
          threadId: thread.id,
          kind: MerchantSupportMessageKind.SYSTEM,
          state: MerchantSupportMessageState.AVAILABLE,
          originalBody:
            "Checkout recovery is paused because your store is using a temporary tunnel URL. Connect the plugin using your permanent store URL to enable recovery.",
          sourceLanguageTag: "en-GB",
          systemCode: WOO_RECOVERY_URL_BLOCKED,
          systemVersion: "1",
          sourceKey: `woo-recovery-url-blocked:${principal.shopId}`,
          availableAt,
        }],
      });
      if (notice.count === 1)
        await tx.merchantSupportThread.updateMany({
          where: {
            id: thread.id,
            OR: [{ lastMessageAt: null }, { lastMessageAt: { lt: availableAt } }],
          },
          data: { lastMessageAt: availableAt },
        });
    });
    return true;
  };
}
