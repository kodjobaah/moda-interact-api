import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createWooConsentRoute } from "../../../../src/woocommerce/consent/routes.js";
import { WooUnauthenticatedError } from "../../../../src/auth/woo-installation/authenticator.js";
import { consentEvent } from "../../../fixtures/woocommerce/consent/event.js";
import type { WooCheckoutChoice } from "../../../../src/woocommerce/consent/checkout-choice.js";
import { createWooConsentPhoneDiagnostics } from "../../../../src/woocommerce/consent/phone-diagnostics.js";
import {
  WOO_CONSENT_PATH,
  type WooConsentEvent,
} from "../../../../src/woocommerce/consent/contract.js";

async function requestRoute(
  deps: Parameters<typeof createWooConsentRoute>[0],
  body: unknown,
  settings: { headers?: Record<string, string>; path?: string } = {},
) {
  const route = createWooConsentRoute(deps);
  const server = createServer((req, res) => {
    void route.handle(req, res).then((handled) => {
      if (!handled && !res.headersSent) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    const resp = await fetch(
      `http://127.0.0.1:${port}${settings.path ?? WOO_CONSENT_PATH}`,
      {
        method: "POST",
        headers: { "content-type": "application/json", ...settings.headers },
        body: JSON.stringify(body),
      },
    );
    return {
      status: resp.status,
      json: (await resp.json()) as Record<string, unknown>,
      cache: resp.headers.get("cache-control"),
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
const principal = {
  shopId: "shop-1",
  installationId: "install-1",
  canonicalSiteUrl: "https://woo.example",
  credentialVersion: 1,
};
const logger = { info() {}, warn() {}, error() {} } as never;

test("checkout checkbox observations leave the recipient consent ledger alone", async () => {
  const choice: WooCheckoutChoice = {
    schemaVersion: "woo.checkout-consent.v1",
    checkoutKey: "woo-checkout-1",
    requestId: "moda-1",
    canonicalPhone: "447400123456",
    occurredAt: new Date().toISOString(),
    checked: false,
    explicitUncheck: false,
  };
  const observed: WooCheckoutChoice[] = [];
  const diagnosticLines: string[] = [];
  const deps = {
    authenticator: { authenticate: async () => principal },
    logger,
    phoneDiagnostics: createWooConsentPhoneDiagnostics(
      principal.shopId,
      "test",
      (line) => diagnosticLines.push(line),
    ),
    service: {
      record: async () =>
        assert.fail("observations do not change phone consent"),
    },
    recordCheckoutChoice: async (shopId: string, event: WooCheckoutChoice) => {
      assert.equal(shopId, principal.shopId);
      observed.push(event);
    },
  };
  const result = await requestRoute(deps, choice);
  assert.equal(result.status, 200);
  assert.deepEqual(result.json, {
    schemaVersion: "woo.checkout-consent.v1",
    status: "recorded",
  });
  assert.deepEqual(observed, [choice]);
  assert.equal(
    (
      await requestRoute(deps, {
        ...choice,
        checked: true,
        explicitUncheck: true,
      })
    ).status,
    400,
  );
  assert.equal(observed.length, 1);
  assert.equal(diagnosticLines.length, 1);
  const diagnostic = JSON.parse(diagnosticLines[0]!);
  assert.equal(diagnostic.event, "woocommerce.consent.phone_diagnostic");
  assert.deepEqual(diagnostic.data, {
    shopId: principal.shopId,
    phone: `+${choice.canonicalPhone}`,
    stage: "checkout_observation",
    checkoutKey: choice.checkoutKey,
    requestId: choice.requestId,
    occurredAt: choice.occurredAt,
    checked: false,
    explicitUncheck: false,
  });
});

test("consent POST authenticates before processing and sends no-store only after commit", async () => {
  let records = 0;
  const deps = {
    authenticator: { authenticate: async () => principal },
    logger,
    service: {
      record: async () => {
        records++;
        return {
          schemaVersion: "woo.whatsapp-consent.v2" as const,
          status: "recorded" as const,
          decision: "GRANT" as const,
          consentRevision: "1",
          decisionSequence: "1",
        };
      },
    },
  };
  const result = await requestRoute(deps, consentEvent());
  assert.equal(result.status, 200);
  assert.equal(result.json.status, "recorded");
  assert.equal(result.cache, "no-store");
  assert.equal(records, 1);
  assert.equal(
    (await requestRoute(deps, { ...consentEvent(), shopId: "spoof" })).status,
    400,
  );
  assert.equal(
    (
      await requestRoute(deps, consentEvent(), {
        path: `${WOO_CONSENT_PATH}?x=1`,
      })
    ).status,
    400,
  );
  assert.equal(records, 1);
});

test("revoked credentials, DB outage and malformed extra fields fail closed", async () => {
  let records = 0;
  const denied = await requestRoute(
    {
      authenticator: {
        authenticate: async () => {
          throw new WooUnauthenticatedError();
        },
      },
      service: {
        record: async () => {
          records++;
          throw new Error("unreachable");
        },
      },
      logger,
    },
    consentEvent(),
  );
  assert.equal(denied.status, 401);
  assert.equal(records, 0);
  const outage = await requestRoute(
    {
      authenticator: { authenticate: async () => principal },
      service: {
        record: async () => {
          throw new Error("db down");
        },
      },
      logger,
    },
    consentEvent(),
  );
  assert.deepEqual(
    [outage.status, outage.json.error],
    [503, "consent_unavailable"],
  );
  const forged = await requestRoute(
    {
      authenticator: { authenticate: async () => principal },
      service: {
        record: async () => {
          records++;
          throw new Error("unreachable");
        },
      },
      logger,
    },
    { ...consentEvent(), sessionVerified: true },
  );
  assert.equal(forged.status, 400);
  assert.equal(records, 0);
});

test("v2 six-field POST uses the same authenticated route and echoes v2 in the acknowledgement", async () => {
  const accepted: string[] = [];
  const diagnosticLines: string[] = [];
  const deps = {
    authenticator: { authenticate: async () => principal },
    logger,
    phoneDiagnostics: createWooConsentPhoneDiagnostics(
      principal.shopId,
      "test",
      (line) => diagnosticLines.push(line),
    ),
    service: {
      record: async (_principal: typeof principal, event: WooConsentEvent) => {
        accepted.push(event.eventId);
        return {
          schemaVersion: event.schemaVersion,
          status: "recorded" as const,
          decision: event.decision,
          consentRevision: "1",
          decisionSequence: "1",
        };
      },
    },
  };
  const reply = await requestRoute(deps, consentEvent());
  assert.equal(reply.status, 200);
  assert.equal(reply.json.schemaVersion, "woo.whatsapp-consent.v2");
  assert.equal(reply.cache, "no-store");
  assert.deepEqual(accepted, ["woo-optin-001"]);
  assert.equal(diagnosticLines.length, 1);
  assert.deepEqual(JSON.parse(diagnosticLines[0]!).data, {
    shopId: principal.shopId,
    phone: `+${consentEvent().canonicalPhone}`,
    stage: "consent_write",
    occurredAt: consentEvent().occurredAt,
    decision: "GRANT",
    outcome: "recorded",
    continued: false,
  });
  assert.equal(
    (await requestRoute(deps, { ...consentEvent(), customerId: "other" }))
      .status,
    400,
  );
  assert.deepEqual(accepted, ["woo-optin-001"]);
  assert.equal(
    (
      await requestRoute(deps, {
        ...consentEvent(),
        schemaVersion: "woo.whatsapp-consent.v1",
      })
    ).status,
    400,
  );
  const continued = consentEvent({
    eventId: "woo-optin-002",
    continuedFromEventId: consentEvent().eventId,
    canonicalPhone: "447400123457",
  });
  assert.equal((await requestRoute(deps, continued)).status, 200);
  assert.equal(diagnosticLines.length, 2);
  assert.deepEqual(JSON.parse(diagnosticLines[1]!).data, {
    shopId: principal.shopId,
    phone: `+${continued.canonicalPhone}`,
    stage: "consent_write",
    occurredAt: continued.occurredAt,
    decision: "GRANT",
    outcome: "recorded",
    continued: true,
  });
});

test("full recipient diagnostics require an enabled shop match", () => {
  const lines: string[] = [];
  const emit = (line: string) => lines.push(line);
  const diagnostic = {
    stage: "consent_status" as const,
    canonicalPhone: consentEvent().canonicalPhone,
    outcome: "CONFIRMED_GRANTED" as const,
  };

  createWooConsentPhoneDiagnostics(undefined, "test", emit)(
    principal.shopId,
    diagnostic,
  );
  createWooConsentPhoneDiagnostics("another-shop", "test", emit)(
    principal.shopId,
    diagnostic,
  );
  assert.deepEqual(lines, []);
});
