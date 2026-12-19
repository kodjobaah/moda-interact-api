import {
  MessageContentType,
  MessageDirection,
  MessageTranscriptionStatus,
  Prisma,
} from "@prisma/client";
import {
  RecoveryDetailIntegrityError,
  knownEnum,
  recoveryValue,
  type RecoveryDetailMessage,
  type RecoveryDetailPage,
  type RecoveryRelatedItem,
} from "./contracts.js";
import { encodeDetailCursor, type DetailNavigation } from "./cursor.js";
import { recoveryBasket } from "./basket.js";
import { cancellationHistorySelect, projectCancellationReason } from "../cancellation-reason.js";
import {
  merchantCheckoutHistory,
  merchantVisibleWooRecovery,
} from "../merchant-visibility.js";
import {
  projectConversationDeliveryParts,
  projectConversationImage,
} from "./conversation-delivery-preview.js";
import {
  readConversationTemplatePreviews,
  type ConversationTemplatePreview,
} from "./conversation-template-preview.js";
import {
  messageModeration,
  readMessageModeration,
  type MessageModeration,
} from "./moderation.js";

const messageSelect = {
  id: true,
  createdAt: true,
  direction: true,
  senderType: true,
  status: true,
  contentType: true,
  content: true,
  dispatchProviderAccountId: true,
  transcriptionStatus: true,
  sentAt: true,
  deliveredAt: true,
  readAt: true,
} as const satisfies Prisma.ConversationMessageSelect;
type MessageRow = Prisma.ConversationMessageGetPayload<{
  select: typeof messageSelect;
}>;

const mediaSelect = {
  outboundPresentation: true,
  providerMessageId: true,
  deliveryParts: {
    orderBy: { ordinal: "asc" },
    select: {
      ordinal: true,
      state: true,
      payload: true,
      acknowledgedAt: true,
      deliveredAt: true,
      readAt: true,
    },
  },
} as const satisfies Prisma.ConversationMessageSelect;
type MediaRow = Prisma.ConversationMessageGetPayload<{
  select: typeof mediaSelect;
}>;

const relatedSelect = {
  id: true,
  status: true,
  totalPrice: true,
  currency: true,
  detectedAt: true,
} as const satisfies Prisma.CheckoutRecoverySelect;
type RelatedRow = Prisma.CheckoutRecoveryGetPayload<{
  select: typeof relatedSelect;
}>;
type ReadTransaction = Prisma.TransactionClient;

function beforeMessage(
  at: Date,
  id: string,
): Prisma.ConversationMessageWhereInput {
  return { OR: [{ createdAt: { lt: at } }, { createdAt: at, id: { lt: id } }] };
}
function afterMessage(
  at: Date,
  id: string,
): Prisma.ConversationMessageWhereInput {
  return { OR: [{ createdAt: { gt: at } }, { createdAt: at, id: { gt: id } }] };
}
function newerRecovery(
  at: Date,
  id: string,
): Prisma.CheckoutRecoveryWhereInput {
  return {
    OR: [{ detectedAt: { gt: at } }, { detectedAt: at, id: { gt: id } }],
  };
}
function olderRecovery(
  at: Date,
  id: string,
): Prisma.CheckoutRecoveryWhereInput {
  return {
    OR: [{ detectedAt: { lt: at } }, { detectedAt: at, id: { lt: id } }],
  };
}

function messageDto(
  row: MessageRow & Partial<MediaRow>,
  moderation: MessageModeration,
  previews: ReadonlyMap<string, ConversationTemplatePreview | null>,
  includeTemplatePreview: boolean,
  includeMedia: boolean,
  shopId: string,
): RecoveryDetailMessage {
  const direction = knownEnum(MessageDirection, row.direction);
  const contentType =
    knownEnum(MessageContentType, row.contentType) ??
    MessageContentType.UNSUPPORTED;
  const transcription =
    contentType === MessageContentType.AUDIO
      ? knownEnum(MessageTranscriptionStatus, row.transcriptionStatus)
      : null;
  const readable =
    contentType === MessageContentType.TEXT ||
    (contentType === MessageContentType.AUDIO &&
      transcription === MessageTranscriptionStatus.COMPLETED);
  if (readable && row.content.length > 32000)
    throw new RecoveryDetailIntegrityError();
  const preview = previews.get(row.id);
  const showMedia = includeMedia && direction === MessageDirection.OUTBOUND;
  const parts = showMedia
    ? projectConversationDeliveryParts(row.deliveryParts, shopId)
    : [];
  const imageUrl =
    showMedia &&
    !parts.length &&
    row.providerMessageId &&
    ["SENT", "DELIVERED", "READ"].includes(row.status)
      ? projectConversationImage(row.outboundPresentation, row.content, shopId)
      : null;
  const previewText = preview
    ? [
        preview.headerText,
        preview.body,
        preview.footer,
        ...preview.buttons.map(({ label }) => label),
      ]
        .filter(Boolean)
        .join("\n")
    : preview;
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    direction,
    sender: row.senderType,
    ...moderation,
    content: {
      type: contentType,
      text: readable
        ? previewText === undefined
          ? row.content
          : previewText
        : null,
      transcriptionStatus: transcription,
      ...(includeTemplatePreview && preview ? { template: preview } : {}),
      ...(imageUrl ? { imageUrl } : {}),
      ...(parts.length ? { parts } : {}),
    },
    delivery:
      direction === MessageDirection.OUTBOUND
        ? {
            status: row.status,
            sentAt: row.sentAt?.toISOString() ?? null,
            deliveredAt: row.deliveredAt?.toISOString() ?? null,
            readAt: row.readAt?.toISOString() ?? null,
          }
        : null,
  };
}

/** Chronological display with keyset pagination; latest and previous read backwards then reverse. */
export async function readMessagePage(
  tx: ReadTransaction,
  shopId: string,
  recoveryId: string,
  conversationId: string,
  nav: DetailNavigation,
  includeTemplatePreview = false,
  includeMedia = false,
): Promise<RecoveryDetailPage<RecoveryDetailMessage>> {
  const descending = nav.direction === "latest" || nav.direction === "previous";
  const where: Prisma.ConversationMessageWhereInput = {
    conversationId,
    ...(nav.boundary
      ? descending
        ? beforeMessage(nav.boundary.at, nav.boundary.id)
        : afterMessage(nav.boundary.at, nav.boundary.id)
      : {}),
  };
  const fetched = await tx.conversationMessage.findMany({
    where,
    orderBy: [
      { createdAt: descending ? "desc" : "asc" },
      { id: descending ? "desc" : "asc" },
    ],
    take: 51,
    select: { ...messageSelect, ...(includeMedia ? mediaSelect : {}) },
  });
  const rows = fetched.slice(0, 50);
  if (descending) rows.reverse();
  if (rows.length === 0)
    return {
      schemaVersion: 1,
      items: [],
      previousCursor: null,
      nextCursor: null,
    };
  const first = rows[0]!;
  const last = rows[rows.length - 1]!;
  const oppositeWhere = descending
    ? { conversationId, ...afterMessage(last.createdAt, last.id) }
    : { conversationId, ...beforeMessage(first.createdAt, first.id) };
  const [moderation, opposite, previews] = await Promise.all([
    // Exact returned page only, never a full moderation-history export.
    readMessageModeration(
      tx,
      shopId,
      conversationId,
      rows.map((row) => row.id),
    ),
    nav.boundary
      ? tx.conversationMessage.findFirst({
          where: oppositeWhere,
          select: { id: true },
        })
      : Promise.resolve(null),
    readConversationTemplatePreviews(tx, rows, shopId),
  ]);
  const hasFetchedDirection = fetched.length > rows.length;
  const hasPrevious = descending ? hasFetchedDirection : Boolean(opposite);
  const hasNext = descending ? Boolean(opposite) : hasFetchedDirection;
  return {
    schemaVersion: 1,
    items: rows.map((row) =>
      messageDto(
        row,
        messageModeration(row.id, moderation),
        previews,
        includeTemplatePreview,
        includeMedia,
        shopId,
      ),
    ),
    previousCursor: hasPrevious
      ? encodeDetailCursor(shopId, recoveryId, "messages", "previous", {
          at: first.createdAt,
          id: first.id,
        })
      : null,
    nextCursor: hasNext
      ? encodeDetailCursor(shopId, recoveryId, "messages", "next", {
          at: last.createdAt,
          id: last.id,
        })
      : null,
  };
}

/** Newest-first related recoveries; no cross-shop/customer fallback or PII guessing. */
export async function readRelatedPage(
  tx: ReadTransaction,
  shopId: string,
  recoveryId: string,
  customerId: string,
  nav: DetailNavigation,
  checkout?: { key: string; cycle: number },
): Promise<RecoveryDetailPage<RecoveryRelatedItem>> {
  const newer = nav.direction === "previous";
  const section = checkout ? "cycles" : "related";
  const base: Prisma.CheckoutRecoveryWhereInput = {
    shopId,
    id: { not: recoveryId },
    ...(checkout
      ? {
          OR: [merchantVisibleWooRecovery, merchantCheckoutHistory],
          checkoutToken: checkout.key,
          generation: { lt: checkout.cycle },
        }
      : { AND: [merchantVisibleWooRecovery], customerId }),
  };
  const where: Prisma.CheckoutRecoveryWhereInput = {
    ...base,
    ...(nav.boundary
      ? newer
        ? newerRecovery(nav.boundary.at, nav.boundary.id)
        : olderRecovery(nav.boundary.at, nav.boundary.id)
      : {}),
  };
  const fetched = await tx.checkoutRecovery.findMany({
    where,
    orderBy: [
      { detectedAt: newer ? "asc" : "desc" },
      { id: newer ? "asc" : "desc" },
    ],
    take: 6,
    select: checkout
      ? { ...relatedSelect, generation: true, lineItems: true, statusHistory: cancellationHistorySelect }
      : relatedSelect,
  });
  const rows: (RelatedRow & {
    generation?: number;
    lineItems?: Prisma.JsonValue;
    statusHistory?: { reason: string | null }[];
  })[] = fetched.slice(0, 5);
  if (newer) rows.reverse();
  if (!rows.length)
    return {
      schemaVersion: 1,
      items: [],
      previousCursor: null,
      nextCursor: null,
    };
  const first = rows[0]!;
  const last = rows[rows.length - 1]!;
  const oppositeWhere = newer
    ? { ...base, ...olderRecovery(last.detectedAt, last.id) }
    : { ...base, ...newerRecovery(first.detectedAt, first.id) };
  const opposite = nav.boundary
    ? await tx.checkoutRecovery.findFirst({
        where: oppositeWhere,
        select: { id: true },
      })
    : null;
  const hasFetchedDirection = fetched.length > rows.length;
  const hasPrevious = newer ? hasFetchedDirection : Boolean(opposite);
  const hasNext = newer ? Boolean(opposite) : hasFetchedDirection;
  return {
    schemaVersion: 1,
    items: rows.map((row) => {
      const value = recoveryValue(row.totalPrice, row.currency);
      return {
        id: row.id,
        status: row.status,
        value,
        detectedAt: row.detectedAt.toISOString(),
        ...(checkout
          ? {
              cycle: row.generation,
              basket: recoveryBasket(row.lineItems, value, row.currency),
              ...projectCancellationReason(row),
            }
          : {}),
      };
    }),
    previousCursor: hasPrevious
      ? encodeDetailCursor(shopId, recoveryId, section, "previous", {
          at: first.detectedAt,
          id: first.id,
        })
      : null,
    nextCursor: hasNext
      ? encodeDetailCursor(shopId, recoveryId, section, "next", {
          at: last.detectedAt,
          id: last.id,
        })
      : null,
  };
}
