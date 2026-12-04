import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { and, asc, eq, inArray } from "drizzle-orm";

import { type Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { type RepositoryQueryTransaction as DrizzleTransaction } from "~/server/db/repository-access.boundary";
import { repositoryQueries as unwrapDb } from "~/server/db/repository-access.boundary";
import {
  email as emailTable,
  orderMail,
  orderMailAttachment,
} from "~/server/db/retained-tables";

/** Mail providers that store retained originals in OrderMail/OrderMailAttachment. */
export const RETAINED_MAIL_PROVIDERS = ["gmail", "inbound"] as const;
export type RetainedMailProvider = (typeof RETAINED_MAIL_PROVIDERS)[number];

/** The original owns content; Email alone owns provider identity and headers. */
export const retainedMailProjection = {
  id: orderMail.id,
  emailId: emailTable.id,
  ledgerPartyId: orderMail.ledgerPartyId,
  vendorId: orderMail.vendorId,
  rawChecksum: orderMail.rawChecksum,
  content: orderMail.content,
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
  id: retainedMailProjection.id,
  emailId: retainedMailProjection.emailId,
  ledgerPartyId: retainedMailProjection.ledgerPartyId,
  provider: retainedMailProjection.provider,
  mailboxId: retainedMailProjection.mailboxId,
  messageId: retainedMailProjection.messageId,
  rawChecksum: retainedMailProjection.rawChecksum,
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

export async function readRetainedMail(
  db: Database | DrizzleTransaction,
  input: RetainedMailFilter,
  lock?: "update" | "share",
) {
  const query = unwrapDb(db)
    .select(retainedMailProjection)
    .from(orderMail)
    .innerJoin(emailTable, retainedMailJoin)
    .where(retainedMailCondition(input))
    .orderBy(asc(orderMail.id));
  return lock ? query.for(lock) : query;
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
  return lock ? query.for(lock) : query;
}

export type RetainedMail = Awaited<ReturnType<typeof readRetainedMail>>[number];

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
