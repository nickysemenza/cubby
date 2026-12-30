import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import type { RetainedMailContent } from "@cubby/schemas/mailbox-research";
import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { type Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { type RepositoryQueryTransaction as DrizzleTransaction } from "~/server/db/repository-access.boundary";
import { repositoryQueries as unwrapDb } from "~/server/db/repository-access.boundary";
import {
  email as emailTable,
  orderMail,
  orderMailAttachment,
} from "~/server/db/retained-tables";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";

import {
  EMPTY_RETAINED_MAIL_CONTENT,
  getOrderMailContent,
  productionOrderMailContentStorage,
  type OrderMailContentStorage,
} from "./order-mail-content-storage";

/** Mail providers that store retained originals in OrderMail/OrderMailAttachment. */
export const RETAINED_MAIL_PROVIDERS = ["gmail"] as const;
export type RetainedMailProvider = (typeof RETAINED_MAIL_PROVIDERS)[number];

/** A retained mail source key: `<provider>:<mailboxId>:<messageId>[:attachment:<part>]`. */
export function parseMailSourceKey(externalKey: string) {
  const match = /^gmail:(.+?):([^:]+)(?::attachment:(.+))?$/u.exec(externalKey);
  const provider: RetainedMailProvider | undefined = match
    ? "gmail"
    : undefined;
  const [, mailboxId, messageId, attachmentId] = match ?? [];
  return { provider, mailboxId, messageId, attachmentId };
}

/** The order numbers read from a mail's current text. */
export const currentOrderKeys = sql<
  string[] | null
>`CASE WHEN ${emailTable.mailKeysChecksum} = ${emailTable.checksum} AND jsonb_typeof(${emailTable.orderKeys}) = 'array' THEN ${emailTable.orderKeys} END`;

/**
 * Raw SQL projection for retained mail rows before hydrating `content` from R2.
 * Callers must pass selected rows through {@link hydrateRetainedMailRow} or
 * {@link hydrateRetainedMailRows} before reading `content`.
 */
export const retainedMailRowProjection = {
  id: orderMail.id,
  emailId: emailTable.id,
  ledgerPartyId: orderMail.ledgerPartyId,
  vendorId: orderMail.vendorId,
  rawChecksum: orderMail.rawChecksum,
  contentObjectKey: orderMail.contentObjectKey,
  hasRetainedText: orderMail.hasRetainedText,
  hasRetainedBody: orderMail.hasRetainedBody,
  headers: orderMail.headers,
  createdAt: orderMail.createdAt,
  updatedAt: orderMail.updatedAt,
  provider: emailTable.provider,
  mailboxId: emailTable.mailboxId,
  messageId: emailTable.messageId,
  threadId: emailTable.threadId,
  historyId: emailTable.historyId,
  sender: emailTable.sender,
  subject: emailTable.subject,
  receivedAt: emailTable.receivedAt,
  orderKeys: currentOrderKeys,
};

/** A stale or foreign content pointer cannot borrow the Email's ownership. */
export const retainedMailJoin = and(
  eq(orderMail.id, emailTable.orderMailId),
  eq(orderMail.ledgerPartyId, emailTable.ledgerPartyId),
);

type RetainedMailFilter = {
  ledgerPartyIds: readonly LedgerPartyId[];
  provider?: RetainedMailProvider;
  mailboxId?: string;
  messageId?: string;
  orderMailIds?: readonly string[];
};

const retainedMailIdentityProjection = {
  id: retainedMailRowProjection.id,
  emailId: retainedMailRowProjection.emailId,
  ledgerPartyId: retainedMailRowProjection.ledgerPartyId,
  provider: retainedMailRowProjection.provider,
  mailboxId: retainedMailRowProjection.mailboxId,
  messageId: retainedMailRowProjection.messageId,
  rawChecksum: retainedMailRowProjection.rawChecksum,
  contentObjectKey: retainedMailRowProjection.contentObjectKey,
  hasRetainedText: retainedMailRowProjection.hasRetainedText,
  hasRetainedBody: retainedMailRowProjection.hasRetainedBody,
};

const retainedMailCondition = (input: RetainedMailFilter) =>
  and(
    inArray(emailTable.ledgerPartyId, [...input.ledgerPartyIds]),
    input.provider === undefined
      ? inArray(emailTable.provider, [...RETAINED_MAIL_PROVIDERS])
      : eq(emailTable.provider, input.provider),
    notDeleted(emailTable),
    input.mailboxId === undefined
      ? undefined
      : eq(emailTable.mailboxId, input.mailboxId),
    input.messageId === undefined
      ? undefined
      : eq(emailTable.messageId, input.messageId),
    input.orderMailIds === undefined
      ? undefined
      : inArray(orderMail.id, [...input.orderMailIds]),
  );

type OrderMailContentColumns = {
  contentObjectKey: string | null;
  headers: Record<string, string> | null;
};

const disposedMailContent = (
  headers: Record<string, string> | null,
): RetainedMailContent =>
  headers
    ? { ...EMPTY_RETAINED_MAIL_CONTENT, headers }
    : EMPTY_RETAINED_MAIL_CONTENT;

/**
 * Load an `OrderMail`'s full `RetainedMailContent` from R2 (`contentObjectKey`),
 * or return an empty shell with inline attribution `headers` after disposal.
 */
export async function resolveOrderMailContent(
  row: OrderMailContentColumns,
  storage: OrderMailContentStorage = productionOrderMailContentStorage,
): Promise<RetainedMailContent> {
  if (row.contentObjectKey !== null) {
    return getOrderMailContent(storage, row.contentObjectKey);
  }
  return disposedMailContent(row.headers);
}

const HYDRATION_CONCURRENCY = 8;

export async function hydrateRetainedMailRow<T extends OrderMailContentColumns>(
  row: T,
  storage: OrderMailContentStorage = productionOrderMailContentStorage,
): Promise<T & { content: RetainedMailContent }> {
  const content = await resolveOrderMailContent(row, storage);
  return { ...row, content };
}

export async function hydrateRetainedMailRows<
  T extends OrderMailContentColumns,
>(
  rows: readonly T[],
  storage: OrderMailContentStorage = productionOrderMailContentStorage,
): Promise<(T & { content: RetainedMailContent })[]> {
  if (rows.length === 0) return [];
  const keys = [
    ...new Set(
      rows.flatMap((row) =>
        row.contentObjectKey !== null ? [row.contentObjectKey] : [],
      ),
    ),
  ];
  const fetched = new Map<string, RetainedMailContent>();
  for (let offset = 0; offset < keys.length; offset += HYDRATION_CONCURRENCY) {
    const batch = keys.slice(offset, offset + HYDRATION_CONCURRENCY);
    const results = await Promise.all(
      batch.map(
        async (key) => [key, await getOrderMailContent(storage, key)] as const,
      ),
    );
    for (const [key, content] of results) {
      fetched.set(key, content);
    }
  }
  return rows.map((row) => {
    const content =
      row.contentObjectKey !== null
        ? fetched.get(row.contentObjectKey)!
        : disposedMailContent(row.headers);
    return { ...row, content };
  });
}

/**
 * Postgres-only retained mail metadata (full `retainedMailRowProjection`), with
 * zero R2 I/O. Use when callers do not need `.content`, or when preloading and
 * revalidating `rawChecksum`/`contentObjectKey`/`headers` under a lock.
 */
export async function readRetainedMailRows(
  db: Database | DrizzleTransaction,
  input: RetainedMailFilter,
  lock?: "update" | "share",
) {
  const query = unwrapDb(db)
    .select(retainedMailRowProjection)
    .from(orderMail)
    .innerJoin(emailTable, retainedMailJoin)
    .where(retainedMailCondition(input))
    .orderBy(asc(orderMail.id));
  return lock ? await query.for(lock) : await query;
}

export type RetainedMailRow = Awaited<
  ReturnType<typeof readRetainedMailRows>
>[number];

export async function readRetainedMail(
  db: Database | DrizzleTransaction,
  input: RetainedMailFilter,
  lock?: "update" | "share",
  storage: OrderMailContentStorage = productionOrderMailContentStorage,
) {
  const rows = await readRetainedMailRows(db, input, lock);
  return hydrateRetainedMailRows(rows, storage);
}

export async function readRetainedMailIdentity(
  db: Database | DrizzleTransaction,
  input: RetainedMailFilter,
  lock?: "update" | "share",
) {
  const query = unwrapDb(db)
    .select(retainedMailIdentityProjection)
    .from(orderMail)
    .innerJoin(emailTable, retainedMailJoin)
    .where(retainedMailCondition(input))
    .orderBy(asc(orderMail.id));
  return lock ? await query.for(lock) : await query;
}

export type RetainedMail = Awaited<ReturnType<typeof readRetainedMail>>[number];

type MailContentIdentity = Pick<
  RetainedMail,
  "id" | "rawChecksum" | "contentObjectKey" | "headers"
>;

/** Whether content read before a transaction still belongs to the row read inside it. */
export function matchesPreloadedMail(
  row: MailContentIdentity,
  preloaded: MailContentIdentity,
) {
  return (
    row.id === preloaded.id &&
    row.rawChecksum === preloaded.rawChecksum &&
    row.contentObjectKey === preloaded.contentObjectKey &&
    canonicalJson(jsonSnapshot.parse(row.headers)) ===
      canonicalJson(jsonSnapshot.parse(preloaded.headers))
  );
}

/** MIME part order matches the attachment-name suffix of an acquired original. */
export async function readRetainedMailAttachmentNames(
  db: Database,
  orderMailId: string,
): Promise<string[]> {
  const rows = await unwrapDb(db)
    .select({
      name: orderMailAttachment.filename,
      part: orderMailAttachment.providerAttachmentId,
    })
    .from(orderMailAttachment)
    .where(eq(orderMailAttachment.orderMailId, orderMailId));
  return rows
    .sort((a, b) => a.part.localeCompare(b.part, "en", { numeric: true }))
    .map(({ name }) => name);
}
