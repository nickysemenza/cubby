import {
  parseEntityId,
  type EntityId,
  type RunId,
} from "@cubby/schemas/identifiers";
import type { MailboxClassification } from "@cubby/schemas/mailbox-research";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import { senderAddress as extractSenderAddress } from "~/lib/vendor/domains";
import type { Database, DrizzleTransaction } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { mailboxMessage } from "~/server/db/schema";

const normalizeMailboxSenderAddress = (
  raw: string | null | undefined,
): string | null => {
  if (!raw) return null;
  const parsed = extractSenderAddress(raw);
  if (parsed) return parsed;
  const trimmed = raw.trim();
  return trimmed || null;
};

const mailboxMessageWhere = (input: {
  ledgerPartyId: string;
  mailboxId: string;
  messageId: string;
  provider?: string;
}) =>
  and(
    eq(
      mailboxMessage.ledgerPartyId,
      parseEntityId("ledgerParty", input.ledgerPartyId),
    ),
    eq(mailboxMessage.provider, input.provider ?? "gmail"),
    eq(mailboxMessage.mailboxId, input.mailboxId),
    eq(mailboxMessage.messageId, input.messageId),
  );

type MailboxMessageRecordInput = {
  ledgerPartyId: string;
  provider?: string;
  mailboxId: string;
  messageId: string;
  threadId?: string | null;
  internalDate?: Date | null;
  senderAddress?: string | null;
  subject?: string | null;
  classification?: MailboxClassification | null;
  classificationVersion?: string | null;
  checksum?: string | null;
  emailId?: EntityId<"email"> | null;
  discoveryRunId?: EntityId<"run"> | null;
  compactedAt?: Date | null;
  providerRemovedAt?: Date | null;
};

const SENTINEL_MAILBOX_CHECKSUMS = [
  "unavailable",
  "deleted",
  "excluded",
] as const;
const SENTINEL_CHECKSUMS = new Set<string>(SENTINEL_MAILBOX_CHECKSUMS);

export const isSentinelMailboxChecksum = (
  checksum: string | null | undefined,
): boolean => Boolean(checksum && SENTINEL_CHECKSUMS.has(checksum));

/** Never overwrite an existing canonical checksum with a failure or removal sentinel. */
export const mailboxChecksumUpsertSql = sql`CASE
  WHEN EXCLUDED.checksum IS NULL THEN "MailboxMessage".checksum
  WHEN EXCLUDED.checksum = ANY(${textArrayParam(SENTINEL_MAILBOX_CHECKSUMS)})
    AND "MailboxMessage".checksum IS NOT NULL
    AND "MailboxMessage".checksum <> ALL(${textArrayParam(SENTINEL_MAILBOX_CHECKSUMS)})
  THEN "MailboxMessage".checksum
  ELSE EXCLUDED.checksum
END`;

/**
 * Lock existing `MailboxMessage` rows in deterministic canonical key order
 * `(ledgerPartyId, provider, mailboxId, messageId)` BEFORE locking any `Email`
 * rows so promotion, compaction, removal, and publication share one lock order.
 */
export async function lockMailboxMessagesInCanonicalOrder(
  tx: DrizzleTransaction,
  keys: readonly {
    ledgerPartyId: string;
    provider?: string;
    mailboxId: string;
    messageId: string;
  }[],
): Promise<(typeof mailboxMessage.$inferSelect)[]> {
  if (!keys.length) return [];
  const unique = new Map<
    string,
    {
      ledgerPartyId: string;
      provider: string;
      mailboxId: string;
      messageId: string;
    }
  >();
  for (const key of keys) {
    const item = {
      ledgerPartyId: parseEntityId("ledgerParty", key.ledgerPartyId),
      provider: key.provider ?? "gmail",
      mailboxId: key.mailboxId,
      messageId: key.messageId,
    };
    unique.set(
      `${item.ledgerPartyId}\u0000${item.provider}\u0000${item.mailboxId}\u0000${item.messageId}`,
      item,
    );
  }
  const payload = [...unique.values()].sort(
    (a, b) =>
      a.ledgerPartyId.localeCompare(b.ledgerPartyId) ||
      a.provider.localeCompare(b.provider) ||
      a.mailboxId.localeCompare(b.mailboxId) ||
      a.messageId.localeCompare(b.messageId),
  );
  const { rows } = await tx.execute<typeof mailboxMessage.$inferSelect>(sql`
    SELECT mm.*
    FROM "MailboxMessage" mm
    JOIN jsonb_to_recordset(${JSON.stringify(payload)}::jsonb) AS k(
      "ledgerPartyId" uuid,
      provider text,
      "mailboxId" text,
      "messageId" text
    )
      ON mm."ledgerPartyId" = k."ledgerPartyId"
     AND mm.provider = k.provider
     AND mm."mailboxId" = k."mailboxId"
     AND mm."messageId" = k."messageId"
    ORDER BY mm."ledgerPartyId" ASC, mm.provider ASC, mm."mailboxId" ASC, mm."messageId" ASC
    FOR UPDATE OF mm
  `);
  return rows;
}

/**
 * Upsert canonical mailbox identity under `(ledgerPartyId, provider, mailboxId, messageId)`.
 * Preserves `firstSeenAt`, canonical `checksum`, and `discoveryRunId`, and never stores body/HTML/text payloads.
 */
export async function recordMailboxMessage(
  db: Database | DrizzleTransaction,
  input: MailboxMessageRecordInput,
): Promise<typeof mailboxMessage.$inferSelect> {
  const now = new Date();
  const normalizedSender = normalizeMailboxSenderAddress(input.senderAddress);
  const subject = input.subject?.trim() || null;
  const [row] = await unwrapDb(db)
    .insert(mailboxMessage)
    .values({
      ledgerPartyId: parseEntityId("ledgerParty", input.ledgerPartyId),
      provider: input.provider ?? "gmail",
      mailboxId: input.mailboxId,
      messageId: input.messageId,
      threadId: input.threadId ?? null,
      internalDate: input.internalDate ?? null,
      senderAddress: normalizedSender,
      subject,
      classification: input.classification ?? null,
      classificationVersion: input.classificationVersion ?? null,
      checksum: input.checksum ?? null,
      emailId: input.emailId ?? null,
      discoveryRunId: input.discoveryRunId ?? null,
      firstSeenAt: now,
      lastSeenAt: now,
      compactedAt:
        input.compactedAt !== undefined
          ? input.compactedAt
          : input.emailId
            ? null
            : null,
      providerRemovedAt: input.providerRemovedAt ?? null,
    })
    .onConflictDoUpdate({
      target: [
        mailboxMessage.ledgerPartyId,
        mailboxMessage.provider,
        mailboxMessage.mailboxId,
        mailboxMessage.messageId,
      ],
      set: {
        lastSeenAt: now,
        threadId: sql`COALESCE(EXCLUDED."threadId", "MailboxMessage"."threadId")`,
        internalDate: sql`COALESCE(EXCLUDED."internalDate", "MailboxMessage"."internalDate")`,
        senderAddress: sql`COALESCE(EXCLUDED."senderAddress", "MailboxMessage"."senderAddress")`,
        subject: sql`COALESCE(EXCLUDED."subject", "MailboxMessage"."subject")`,
        ...(input.classification !== undefined
          ? { classification: input.classification }
          : {}),
        ...(input.classificationVersion !== undefined
          ? { classificationVersion: input.classificationVersion }
          : {}),
        ...(input.checksum !== undefined
          ? { checksum: mailboxChecksumUpsertSql }
          : {}),
        ...(input.emailId !== undefined
          ? {
              emailId: input.emailId,
              ...(input.emailId !== null && input.compactedAt === undefined
                ? { compactedAt: null }
                : {}),
            }
          : {}),
        ...(input.discoveryRunId !== undefined
          ? {
              discoveryRunId: sql`COALESCE("MailboxMessage"."discoveryRunId", EXCLUDED."discoveryRunId")`,
            }
          : {}),
        ...(input.compactedAt !== undefined
          ? { compactedAt: input.compactedAt }
          : {}),
        ...(input.providerRemovedAt !== undefined
          ? {
              providerRemovedAt:
                input.providerRemovedAt === null
                  ? null
                  : sql`COALESCE("MailboxMessage"."providerRemovedAt", EXCLUDED."providerRemovedAt")`,
            }
          : {}),
      },
    })
    .returning();
  if (!row) throw new Error("MailboxMessage upsert returned no row");
  return row;
}

/** Batch-upsert canonical mailbox identities in deterministic canonical key order. */
export async function recordMailboxMessagesBatch(
  db: Database | DrizzleTransaction,
  items: readonly MailboxMessageRecordInput[],
): Promise<void> {
  if (!items.length) return;
  const now = new Date();
  const deduped = new Map<
    string,
    {
      ledgerPartyId: EntityId<"ledgerParty">;
      provider: string;
      mailboxId: string;
      messageId: string;
      threadId: string | null;
      internalDate: Date | null;
      senderAddress: string | null;
      subject: string | null;
      classification: MailboxClassification | null;
      classificationVersion: string | null;
      checksum: string | null;
      emailId: EntityId<"email"> | null;
      discoveryRunId: EntityId<"run"> | null;
      firstSeenAt: Date;
      lastSeenAt: Date;
      compactedAt: Date | null;
      providerRemovedAt: Date | null;
    }
  >();
  for (const item of items) {
    const next = {
      ledgerPartyId: parseEntityId("ledgerParty", item.ledgerPartyId),
      provider: item.provider ?? "gmail",
      mailboxId: item.mailboxId,
      messageId: item.messageId,
      threadId: item.threadId ?? null,
      internalDate: item.internalDate ?? null,
      senderAddress: normalizeMailboxSenderAddress(item.senderAddress),
      subject: item.subject?.trim() || null,
      classification: item.classification ?? null,
      classificationVersion: item.classificationVersion ?? null,
      checksum: item.checksum ?? null,
      emailId: item.emailId ?? null,
      discoveryRunId: item.discoveryRunId ?? null,
      firstSeenAt: now,
      lastSeenAt: now,
      compactedAt:
        item.compactedAt !== undefined
          ? item.compactedAt
          : item.emailId
            ? null
            : null,
      providerRemovedAt: item.providerRemovedAt ?? null,
    };
    const key = `${next.ledgerPartyId}\u0000${next.provider}\u0000${next.mailboxId}\u0000${next.messageId}`;
    const prev = deduped.get(key);
    if (!prev) {
      deduped.set(key, next);
      continue;
    }
    const mergedChecksum =
      next.checksum === null
        ? prev.checksum
        : isSentinelMailboxChecksum(next.checksum) &&
            prev.checksum !== null &&
            !isSentinelMailboxChecksum(prev.checksum)
          ? prev.checksum
          : next.checksum;
    const mergedEmailId = next.emailId ?? prev.emailId;
    deduped.set(key, {
      ...prev,
      threadId: next.threadId ?? prev.threadId,
      internalDate: next.internalDate ?? prev.internalDate,
      senderAddress: next.senderAddress ?? prev.senderAddress,
      subject: next.subject ?? prev.subject,
      classification: next.classification ?? prev.classification,
      classificationVersion:
        next.classificationVersion ?? prev.classificationVersion,
      checksum: mergedChecksum,
      emailId: mergedEmailId,
      discoveryRunId: prev.discoveryRunId ?? next.discoveryRunId,
      compactedAt:
        mergedEmailId !== null ? null : (next.compactedAt ?? prev.compactedAt),
      providerRemovedAt: prev.providerRemovedAt ?? next.providerRemovedAt,
    });
  }
  const sorted = [...deduped.values()].sort(
    (a, b) =>
      a.ledgerPartyId.localeCompare(b.ledgerPartyId) ||
      a.provider.localeCompare(b.provider) ||
      a.mailboxId.localeCompare(b.mailboxId) ||
      a.messageId.localeCompare(b.messageId),
  );
  await unwrapDb(db)
    .insert(mailboxMessage)
    .values(sorted)
    .onConflictDoUpdate({
      target: [
        mailboxMessage.ledgerPartyId,
        mailboxMessage.provider,
        mailboxMessage.mailboxId,
        mailboxMessage.messageId,
      ],
      set: {
        lastSeenAt: now,
        threadId: sql`COALESCE(EXCLUDED."threadId", "MailboxMessage"."threadId")`,
        internalDate: sql`COALESCE(EXCLUDED."internalDate", "MailboxMessage"."internalDate")`,
        senderAddress: sql`COALESCE(EXCLUDED."senderAddress", "MailboxMessage"."senderAddress")`,
        subject: sql`COALESCE(EXCLUDED."subject", "MailboxMessage"."subject")`,
        classification: sql`COALESCE(EXCLUDED.classification, "MailboxMessage".classification)`,
        classificationVersion: sql`COALESCE(EXCLUDED."classificationVersion", "MailboxMessage"."classificationVersion")`,
        checksum: mailboxChecksumUpsertSql,
        emailId: sql`COALESCE(EXCLUDED."emailId", "MailboxMessage"."emailId")`,
        discoveryRunId: sql`COALESCE("MailboxMessage"."discoveryRunId", EXCLUDED."discoveryRunId")`,
        compactedAt: sql`CASE WHEN EXCLUDED."emailId" IS NOT NULL THEN NULL ELSE COALESCE(EXCLUDED."compactedAt", "MailboxMessage"."compactedAt") END`,
        providerRemovedAt: sql`COALESCE("MailboxMessage"."providerRemovedAt", EXCLUDED."providerRemovedAt")`,
      },
    });
}

export async function readMailboxMessage(
  db: Database | DrizzleTransaction,
  input: {
    ledgerPartyId: string;
    mailboxId: string;
    messageId: string;
    provider?: string;
  },
) {
  const [row] = await unwrapDb(db)
    .select()
    .from(mailboxMessage)
    .where(mailboxMessageWhere(input))
    .limit(1);
  return row ?? null;
}

export async function readExistingGmailMessageIds(
  db: Database,
  input: {
    ledgerPartyId: string;
    mailboxId: string;
    messageIds: readonly string[];
  },
): Promise<Set<string>> {
  if (!input.messageIds.length) return new Set();
  const partyId = parseEntityId("ledgerParty", input.ledgerPartyId);
  const uniqueIds = [...new Set(input.messageIds)];
  const { rows } = await getDb(db).execute<{ messageId: string }>(sql`
    SELECT "messageId"
    FROM "Email"
    WHERE "ledgerPartyId" = ${partyId}::uuid
      AND provider = ${"gmail"}
      AND "mailboxId" = ${input.mailboxId}
      AND "messageId" = ANY(${textArrayParam(uniqueIds)})
    UNION
    SELECT "messageId"
    FROM "MailboxMessage"
    WHERE "ledgerPartyId" = ${partyId}::uuid
      AND provider = ${"gmail"}
      AND "mailboxId" = ${input.mailboxId}
      AND "messageId" = ANY(${textArrayParam(uniqueIds)})
  `);
  return new Set(rows.map((row) => row.messageId));
}

/** Broad discovery keeps unrelated originals as compact mailbox identities. */
export async function readBroadDiscoveryUnrelatedIds(
  db: Database,
  input: Parameters<typeof readExistingGmailMessageIds>[1] & { runId: RunId },
) {
  const rows = await getDb(db)
    .select({ messageId: mailboxMessage.messageId })
    .from(mailboxMessage)
    .where(
      and(
        eq(
          mailboxMessage.ledgerPartyId,
          parseEntityId("ledgerParty", input.ledgerPartyId),
        ),
        eq(mailboxMessage.provider, "gmail"),
        eq(mailboxMessage.mailboxId, input.mailboxId),
        eq(mailboxMessage.discoveryRunId, input.runId),
        eq(mailboxMessage.classification, "unrelated"),
        isNull(mailboxMessage.emailId),
        isNull(mailboxMessage.providerRemovedAt),
        inArray(mailboxMessage.messageId, input.messageIds),
      ),
    );
  return rows.map(({ messageId }) => messageId);
}
