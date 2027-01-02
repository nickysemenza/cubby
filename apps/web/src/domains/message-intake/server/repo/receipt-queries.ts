import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type {
  MessageIntakeCounts,
  MessageIntakeEntityRef,
  MessageIntakeReceiptView,
  MessageIntakeTimeline,
} from "@cubby/schemas/message-intake";
import { and, desc, eq, gte, ne, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { ledgerParty, messageIntakeReceipt } from "~/server/db/retained-tables";

export type MessageIntakeReceiptRow = typeof messageIntakeReceipt.$inferSelect;
type ReceiptInsert = typeof messageIntakeReceipt.$inferInsert;

/** Insert a receipt unless its idempotency key already exists; returns the stored row. */
export async function claimReceipt(
  db: Database,
  values: ReceiptInsert,
): Promise<{ row: MessageIntakeReceiptRow; created: boolean }> {
  // A retention sweep can delete the conflicting row after the INSERT
  // observes it. In that case, try to claim the now-unoccupied key again.
  for (let attempt = 0; attempt < 2; attempt++) {
    const [inserted] = await getDb(db)
      .insert(messageIntakeReceipt)
      .values(values)
      .onConflictDoNothing({ target: messageIntakeReceipt.externalKey })
      .returning();
    if (inserted) return { row: inserted, created: true };
    const [existing] = await getDb(db)
      .select()
      .from(messageIntakeReceipt)
      .where(eq(messageIntakeReceipt.externalKey, values.externalKey))
      .limit(1);
    if (existing) return { row: existing, created: false };
  }
  throw new Error("Message intake receipt was not retained.");
}

export async function readReceipt(db: Database, id: string) {
  const [row] = await getDb(db)
    .select()
    .from(messageIntakeReceipt)
    .where(eq(messageIntakeReceipt.id, id))
    .limit(1);
  return row ?? null;
}

/** Claim a queued row for the lifetime of the caller's transaction. */
export async function lockQueuedReceipt(db: Database, id: string) {
  const [row] = await getDb(db)
    .select()
    .from(messageIntakeReceipt)
    .where(
      and(
        eq(messageIntakeReceipt.id, id),
        eq(messageIntakeReceipt.status, "queued"),
      ),
    )
    .for("update", { skipLocked: true });
  return row ?? null;
}

export async function updateReceipt(
  db: Database,
  id: string,
  values: Partial<
    Pick<
      ReceiptInsert,
      | "status"
      | "domain"
      | "parserStage"
      | "entityRefsJson"
      | "summary"
      | "pendingContent"
      | "retainedSnippet"
      | "error"
      | "completedAt"
    >
  >,
  expectedStatus?: MessageIntakeReceiptRow["status"],
) {
  const [row] = await getDb(db)
    .update(messageIntakeReceipt)
    .set(values)
    .where(
      and(
        eq(messageIntakeReceipt.id, id),
        expectedStatus === undefined
          ? undefined
          : eq(messageIntakeReceipt.status, expectedStatus),
      ),
    )
    .returning();
  return row ?? null;
}

/** Receipts whose writes name `ref` (a shipment, purchase or meal shortcode), newest first. */
export async function receiptsReferencing(
  db: Database,
  ref: MessageIntakeEntityRef,
  limit = 10,
): Promise<MessageIntakeReceiptRow[]> {
  return getDb(db)
    .select()
    .from(messageIntakeReceipt)
    .where(
      sql`${messageIntakeReceipt.entityRefsJson} @> ${JSON.stringify([ref])}::jsonb`,
    )
    .orderBy(desc(messageIntakeReceipt.createdAt))
    .limit(limit);
}

const PRUNE_CHUNK_SIZE = 1000;

/** Prune old, settled receipts. Queued work still needs its original text. */
export async function pruneReceiptsBefore(
  db: Database,
  cutoff: Date,
): Promise<number> {
  const client = getDb(db);
  let totalDeleted = 0;
  while (true) {
    const result = await client.execute<{ deleted: number }>(sql`
      WITH doomed AS (
        SELECT ${messageIntakeReceipt.id} AS id
        FROM ${messageIntakeReceipt}
        WHERE ${messageIntakeReceipt.createdAt} < ${cutoff.toISOString()}::timestamptz
          AND ${ne(messageIntakeReceipt.status, "queued")}
        ORDER BY ${messageIntakeReceipt.createdAt} ASC, ${messageIntakeReceipt.id} ASC
        LIMIT ${PRUNE_CHUNK_SIZE}
        FOR UPDATE SKIP LOCKED
      ),
      removed AS (
        DELETE FROM ${messageIntakeReceipt}
        WHERE ${messageIntakeReceipt.id} IN (SELECT id FROM doomed)
        RETURNING 1
      )
      SELECT count(*)::int AS deleted FROM removed
    `);
    const deleted = Number(result.rows[0]?.deleted ?? 0);
    totalDeleted += deleted;
    if (deleted < PRUNE_CHUNK_SIZE) break;
  }
  return totalDeleted;
}

const emptyCounts = (): MessageIntakeCounts => ({
  total: 0,
  queued: 0,
  recorded: 0,
  duplicate: 0,
  unmatched: 0,
  ignored: 0,
  failed: 0,
});

function receiptView(
  row: MessageIntakeReceiptRow,
  ledgerPartyCode: string | null,
): MessageIntakeReceiptView {
  return {
    receiptId: row.id,
    ledgerPartyId: ledgerPartyCode
      ? parseShortcodeFor("ledgerParty", ledgerPartyCode)
      : null,
    channel: row.channel,
    sender: row.sender,
    receivedAt: row.receivedAt.toISOString(),
    status: row.status,
    domain: row.domain ?? null,
    parserStage: row.parserStage ?? null,
    summary: row.summary ?? null,
    error: row.error ?? null,
    entityRefs: row.entityRefsJson,
    retainedSnippet: row.retainedSnippet ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
  };
}

/** `/system/sources`: 7- and 30-day counts by status and the 30 latest receipts per member. */
export async function readMessageIntakeTimeline(
  db: Database,
  now = new Date(),
): Promise<MessageIntakeTimeline> {
  const since30 = new Date(now.getTime() - 30 * 86_400_000);
  const since7 = new Date(now.getTime() - 7 * 86_400_000);
  const grouped = await getDb(db)
    .select({
      status: messageIntakeReceipt.status,
      last7: sql<number>`count(*) FILTER (WHERE ${messageIntakeReceipt.createdAt} >= ${since7})::int`,
      last30: sql<number>`count(*)::int`,
    })
    .from(messageIntakeReceipt)
    .where(gte(messageIntakeReceipt.createdAt, since30))
    .groupBy(messageIntakeReceipt.status);
  const last7Days = emptyCounts();
  const last30Days = emptyCounts();
  for (const row of grouped) {
    last7Days[row.status] += row.last7;
    last7Days.total += row.last7;
    last30Days[row.status] += row.last30;
    last30Days.total += row.last30;
  }
  const ranked = getDb(db)
    .select({
      id: messageIntakeReceipt.id,
      rn: sql<number>`row_number() OVER (PARTITION BY ${messageIntakeReceipt.ledgerPartyId} ORDER BY ${messageIntakeReceipt.createdAt} DESC, ${messageIntakeReceipt.id} DESC)`.as(
        "rn",
      ),
    })
    .from(messageIntakeReceipt)
    .as("ranked");
  const recent = await getDb(db)
    .select({ receipt: messageIntakeReceipt, party: ledgerParty.shortcode })
    .from(messageIntakeReceipt)
    .innerJoin(ranked, eq(ranked.id, messageIntakeReceipt.id))
    .leftJoin(
      ledgerParty,
      eq(ledgerParty.id, messageIntakeReceipt.ledgerPartyId),
    )
    .where(sql`${ranked.rn} <= 30`)
    .orderBy(
      desc(messageIntakeReceipt.createdAt),
      desc(messageIntakeReceipt.id),
    );
  return {
    last7Days,
    last30Days,
    recent: recent.map(({ receipt, party }) => receiptView(receipt, party)),
  };
}
