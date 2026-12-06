import {
  mailAttributionHeaders,
  retainedMailContent,
  type RetainedMailContent,
} from "@cubby/schemas/mailbox-research";

import {
  attemptBlobKey,
  createMemoryBlobStorage,
  decodeGzipJson,
  encodeGzipJson,
  getJsonBlob,
  productionBlobStorage,
  putJsonBlob,
  type ObjectBlobStorage,
} from "~/server/generic/blob-storage/repo/blob-storage";

/** Object-storage seam for retained `OrderMail` content blobs. */
export type OrderMailContentStorage = ObjectBlobStorage;

export const orderMailContentKey = (
  orderMailId: string,
  attemptId: string,
): string =>
  attemptBlobKey("order-mail-content", orderMailId, attemptId, ".json.gz");

export const EMPTY_RETAINED_MAIL_CONTENT: RetainedMailContent = {
  snippet: null,
  bodyText: null,
  bodyHtml: null,
};

const COMPACT_ORDER_MAIL_EXTRA_HEADERS = [
  "subject",
  "date",
  "message-id",
  "x-cubby-inbound-tag",
  "x-cubby-forwarded-by",
  "x-cubby-inbound-to",
] as const;

export const hasRetainedMailText = (content: RetainedMailContent): boolean =>
  Boolean(
    content.snippet?.trim() ||
    content.bodyText?.trim() ||
    content.bodyHtml?.trim(),
  );

export const hasRetainedMailBody = (content: RetainedMailContent): boolean =>
  Boolean(content.bodyText?.trim() || content.bodyHtml?.trim());

/**
 * Keep only addressing, forwarding, identity, and Cubby inbound headers inline
 * on `OrderMail` (~200 B, never TOASTed) while full raw headers stay in R2.
 */
export const compactOrderMailHeaders = (
  headers: Record<string, string> | undefined,
): Record<string, string> | null => {
  if (!headers) return null;
  const compact = mailAttributionHeaders(
    headers,
    COMPACT_ORDER_MAIL_EXTRA_HEADERS,
  );
  return Object.keys(compact).length > 0 ? compact : null;
};

export const encodeOrderMailContent = (
  content: RetainedMailContent,
): Promise<Uint8Array> => encodeGzipJson(retainedMailContent, content);

export const decodeOrderMailContent = (
  bytes: Uint8Array,
): Promise<RetainedMailContent> => decodeGzipJson(retainedMailContent, bytes);

export const putOrderMailContent = (
  storage: OrderMailContentStorage,
  key: string,
  content: RetainedMailContent,
): Promise<void> => putJsonBlob(storage, key, retainedMailContent, content);

export const getOrderMailContent = (
  storage: OrderMailContentStorage,
  key: string,
): Promise<RetainedMailContent> =>
  getJsonBlob(storage, key, retainedMailContent);

export const createMemoryOrderMailContentStorage = createMemoryBlobStorage;

export const productionOrderMailContentStorage: OrderMailContentStorage =
  productionBlobStorage;
