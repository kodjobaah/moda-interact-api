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
