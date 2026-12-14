export interface WooBillingTarget {
  environment: "sandbox" | "production";
  baseUrl: string;
}

export interface WooBillingConfig extends WooBillingTarget {
  apiKey: string;
  apiSecret: string;
}

/** Render fallback for deployments that have no saved billing environment. */
export function loadWooBillingConfig(
  environment: Readonly<Record<string, string | undefined>>,
): WooBillingTarget | null {
  const selectedEnvironment = environment.WOO_BILLING_ENVIRONMENT?.trim();
  if (!selectedEnvironment) return null;
  if (
    selectedEnvironment !== "sandbox" &&
    selectedEnvironment !== "production"
  ) {
    throw new Error("WOO_BILLING_ENVIRONMENT must be sandbox or production");
  }
  return wooBillingTarget(selectedEnvironment);
}

export function wooBillingTarget(
  selectedEnvironment: WooBillingTarget["environment"],
  sandboxBaseUrl?: string,
): WooBillingTarget {
  const sandboxUrl =
    sandboxBaseUrl === undefined
      ? null
      : parseWooBillingSandboxBaseUrl(sandboxBaseUrl);
  if (
    sandboxBaseUrl !== undefined &&
    (!sandboxUrl || selectedEnvironment !== "sandbox")
  ) {
    throw new Error("Invalid WooCommerce sandbox billing endpoint");
  }
  return Object.freeze({
    environment: selectedEnvironment,
    baseUrl:
      selectedEnvironment === "sandbox"
        ? (sandboxUrl?.href ??
          "https://sandbox.woocommerce.com/wp-json/wccom/billing/1.0/")
        : "https://woocommerce.com/wp-json/wccom/billing/1.0/",
  });
}

export function parseWooBillingSandboxBaseUrl(value: string): URL | null {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    /[?#]/.test(url.href) ||
    !/^\/wp-json\/wccom\/billing\/1\.0\/?$/.test(url.pathname)
  ) {
    return null;
  }
  url.pathname = "/wp-json/wccom/billing/1.0/";
  return url;
}
