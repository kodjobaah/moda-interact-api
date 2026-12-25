import type { RecoveryListItem } from "./contract.js";

type CustomerDisplaySource = {
  firstName: string | null;
  lastName: string | null;
  email: string | null;
};

function boundedText(value: string | null, maxLength: number): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, maxLength) : null;
}

export function readCheckoutContactSnapshot(snapshot: unknown) {
  const fields = snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)
    ? (snapshot as Record<string, unknown>)
    : {};
  const text = (key: string, maxLength: number) =>
    typeof fields[key] === "string" ? boundedText(fields[key], maxLength) : null;
  return {
    firstName: text("firstName", 80),
    lastName: text("lastName", 80),
    email: text("email", 320),
    phone: typeof fields.phone === "string" ? fields.phone : null,
  };
}

export function projectRecoveryCustomer(
  customer: CustomerDisplaySource | null,
): RecoveryListItem["customer"] {
  if (!customer) return null;
  const name = [
    boundedText(customer.firstName, 80),
    boundedText(customer.lastName, 80),
  ]
    .filter(Boolean)
    .join(" ");
  return {
    displayName: name ? name.slice(0, 160) : null,
    email: boundedText(customer.email, 320),
  };
}
