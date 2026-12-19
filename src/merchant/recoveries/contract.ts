import type { RecoveryCancellationReason } from "./cancellation-reason.js";
import type {
  RecoveryDeliveryFilter,
  RecoveryStatusFilter,
  RecoveryPageSize,
} from "./query.js";

/** Provider-neutral DTO. Formatting, currencies and translations belong to the UI. */
export interface PendingDeliveryRetry {
  nextAttemptAt: string;
  attemptsMade: number;
  reason?: "RECIPIENT_COOLDOWN";
}

export interface RecoveryListItem {
  id: string;
  status:
    | "DETECTED"
    | "MESSAGE_SENT"
    | "ENGAGED"
    | "COMPLETED"
    | "EXPIRED"
    | "CANCELLED";
  capacityBlocked?: true;
  pendingRetry?: PendingDeliveryRetry;
  cancellationReason?: RecoveryCancellationReason;
  cycle?: number;
  detectedAt: string;
  lastActivityAt: string;
  totalPrice: string | null;
  currency: string | null;
  customer: { displayName: string | null; email: string | null } | null;
}

export interface RecoveryListResponse {
  schemaVersion: 1;
  timeZone: string;
  from: string;
  to: string;
  q: string;
  status: RecoveryStatusFilter;
  delivery?: RecoveryDeliveryFilter;
  page: number;
  pageSize: RecoveryPageSize;
  total: number;
  totalPages: number;
  hasPrevious: boolean;
  hasNext: boolean;
  items: RecoveryListItem[];
}

export class RecoveryListIntegrityError extends Error {
  constructor() {
    super("recovery_list_integrity_invalid");
    this.name = "RecoveryListIntegrityError";
  }
}
