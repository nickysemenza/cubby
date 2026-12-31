/**
 * Independent whole-database oracle for merge+undo verification.
 *
 * - Does NOT reuse production write-recorder table classification; carries its
 *   own short allowlist of tables expected to differ after merge+undo, with an
 *   explicit reason for every entry.
 * - `EmailPurchaseLink` and `SearchDocument` are NOT on the allowlist: they are
 *   compared by effective content natively in PostgreSQL.
 * - Compares native PostgreSQL row representations (`t::text`, i.e.
 *   `record_out`) directly so >2^53 JSON numbers and SQL `NULL` vs JSON `null`
 *   are compared faithfully without JS `JSON.parse` round-tripping.
 * - Verifies effective `DecisionCurrentState` parity (every pre-existing slot
 *   returns to its exact original `kind`, `value`, `field`, `other`,
 *   `actorKind`, `actorId`, and `proposalHash`; new slots must be only
 *   `distinct` identity decisions or `release` rows for newly-created slots).
 */
import type { ActorContext } from "@cubby/schemas/context";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  readWriteReceiptHeader,
  type UndoWriteReceiptResult,
} from "~/server/db/write-recorder";
import { entityKindLiveCountsSql } from "~/server/entity-kernel/repo/entity-identity-writer";
import {
  runLatestUndoableMerge,
  runUndoMerge,
} from "~/server/generic/merge/operations/merge-undo.server";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";

const EXCLUDED_SNAPSHOT_TABLES = new Set<string>([
  "WriteReceipt",
  "WriteReceiptEntry",
  "__drizzle_migrations",
]);

/**
 * Oracle-owned allowlist of tables legitimately expected to advance across
 * merge+undo, each with an explicit reason (audit logs, append-only Decisions,
 * count deltas, and derived dirty-tracking / catalog-revision bookkeeping).
 * `EmailPurchaseLink`, `SearchDocument`, `ShipmentTrackingKey`, and every
 * `*ReadSnapshot` table are NOT on this allowlist: they are compared by
 * effective content natively in PostgreSQL after refreshing derived snapshots.
 */
const EXPECTED_POST_UNDO_DIFF_REASONS: ReadonlyMap<string, string> = new Map([
  ["AuditLog", "append-only merge and undo audit rows"],
  ["Decision", "append-only merge and compensating/distinct Decision rows"],
  [
    "DecisionCurrentState",
    "effective content checked separately; decisionId and at timestamps advance on compensation",
  ],
  [
    "EntityKindCountDelta",
    "append-only +/-1 delta log; net live counts checked separately",
  ],
  [
    "CatalogDeltaState",
    "monotonic catalog revision cursor advanced by merge/undo notifications",
  ],
  ["DerivedDirtyTarget", "derived projection dirty-tracking queue timestamps"],
  ["DerivedWriteReceipt", "derived capture write receipts"],
  [
    "DerivedWriteReceiptSettlement",
    "derived capture receipt settlement timestamps",
  ],
  ["DerivedWriteReceiptTarget", "derived capture target log"],
  [
    "ProductCatalogEntry",
    "placement staleness hashes cleared on product undo for background placement",
  ],
  [
    "ProductConversionCoverage",
    "derived coverage staleness timestamp marked stale on undo",
  ],
]);

/** Derived snapshot tables compared strictly by content (stripping timestamp columns only). */
const CONTENT_COMPARED_SNAPSHOT_TABLES: ReadonlyMap<string, readonly string[]> =
  new Map([
    ["PurchaseReadSnapshot", ["updatedAt"]],
    ["VendorReadSnapshot", ["updatedAt"]],
    ["IngredientReadSnapshot", ["updatedAt"]],
    ["ExpenseReadSnapshot", ["updatedAt"]],
    ["InventoryReadSnapshot", ["updatedAt"]],
    ["ProductReadSnapshot", ["updatedAt"]],
    ["ShipmentReadSnapshot", ["updatedAt"]],
    ["ShipmentTrackingKey", ["createdAt", "updatedAt"]],
    ["QualitySnapshot", ["computedAt"]],
  ]);

/** Tables compared by effective content rather than raw row timestamps/IDs. */
const EFFECTIVE_CONTENT_TABLES = new Set<string>([
  "Email",
  "EmailPurchaseLink",
  "SearchDocument",
  ...CONTENT_COMPARED_SNAPSHOT_TABLES.keys(),
]);

export type ExpectedUndonePair = {
  entityKind: string;
  survivorId: string;
  donorId: string;
};

function canonicalPairKey(pair: ExpectedUndonePair): string {
  const [a, b] = [
    `${pair.entityKind}:${pair.survivorId}`,
    `${pair.entityKind}:${pair.donorId}`,
  ].sort();
  return `${a}\0${b}`;
}

type TableDiff = {
  tableName: string;
  addedCount: number;
  removedCount: number;
  sampleAdded: string[];
  sampleRemoved: string[];
  reason?: string;
};

type EffectiveDecisionSlot = {
  subject: string;
  channel: string;
  slot: string;
  kind: string;
  /** Native Postgres `record_out` over effective columns + `(value IS NULL)` flag. */
  effectiveSignature: string;
};

type DecisionStateDiff = {
  changedSlots: Array<{ slotKey: string; before: string; after: string }>;
  removedSlots: Array<{ slotKey: string; before: string }>;
  unexpectedAddedSlots: Array<{ slotKey: string; kind: string }>;
  expectedDistinctSlots: string[];
};

export type DatabaseDiffReport = {
  unexplained: TableDiff[];
  explained: TableDiff[];
  decisionDiff: DecisionStateDiff;
};

export type ReceiptStats = {
  receiptId: string;
  rawEntryCount: number;
  payloadBytes: number;
  tablesRecorded: string[];
};

export type RecordedMergeOracleReport<T> = {
  mergeResult: T;
  receiptStats: ReceiptStats;
  undoResult: UndoWriteReceiptResult;
  diff: DatabaseDiffReport;
  entityKindCountDiff: Record<string, { before: number; after: number }>;
};

export type NativeDatabaseSnapshot = {
  tables: Map<string, string[]>;
  decisions: Map<string, EffectiveDecisionSlot>;
  emailEffective: string[];
  emailPurchaseLinksEffective: string[];
  searchDocumentsEffective: string[];
  snapshotTablesEffective: Map<string, string[]>;
  columnExemptTablesEffective: Map<string, string[]>;
};

/** Refresh all derived read-snapshot projections so snapshot content can be compared honestly. */
export async function refreshOracleReadSnapshots(db: Database): Promise<void> {
  await drainFixtureDerivedWrites(db);
}

/**
 * Snapshot every public table using PostgreSQL native `t::text` (`record_out`),
 * plus effective `DecisionCurrentState`, `Email` (excluding `projectionComputedAt`),
 * `EmailPurchaseLink`, live `SearchDocument`, every `*ReadSnapshot` /
 * `ShipmentTrackingKey` content (stripping timestamp columns only), and any
 * caller-declared per-table freshness column exemptions.
 */
export async function snapshotAllPublicTables(
  db: Database,
  options: {
    includeReceipts?: boolean;
    exemptColumnsByTable?: ReadonlyMap<string, readonly string[]>;
  } = {},
): Promise<NativeDatabaseSnapshot> {
  const client = getDb(db);
  const { rows: tableRows } = await client.execute<{ tablename: string }>(sql`
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = 'public'
    ORDER BY tablename
  `);

  const tables = new Map<string, string[]>();
  const snapshotTablesEffective = new Map<string, string[]>();
  const columnExemptTablesEffective = new Map<string, string[]>();

  for (const { tablename } of tableRows) {
    if (!options.includeReceipts && EXCLUDED_SNAPSHOT_TABLES.has(tablename)) {
      continue;
    }
    if (tablename === "__drizzle_migrations") continue;
    const { rows } = await client.execute<{ nativeRow: string }>(sql`
      SELECT t::text AS "nativeRow"
      FROM ${sql.identifier(tablename)} AS t
      ORDER BY t::text
    `);
    tables.set(
      tablename,
      rows.map((r) => r.nativeRow),
    );

    const snapDropCols = CONTENT_COMPARED_SNAPSHOT_TABLES.get(tablename);
    if (snapDropCols) {
      const { rows: snapRows } = await client.execute<{ nativeRow: string }>(
        sql`
        SELECT (
          SELECT coalesce(jsonb_object_agg(kv.key, kv.value), '{}'::jsonb)
          FROM jsonb_each(to_jsonb(t)) AS kv(key, value)
          WHERE NOT (kv.key LIKE '%ComputedAt' OR kv.key = ANY(${textArrayParam(snapDropCols)}))
        )::text AS "nativeRow"
        FROM ${sql.identifier(tablename)} AS t
        ORDER BY 1
      `,
      );
      snapshotTablesEffective.set(
        tablename,
        snapRows.map((r) => r.nativeRow),
      );
    }

    const exemptCols = options.exemptColumnsByTable?.get(tablename);
    if (exemptCols && exemptCols.length > 0) {
      const { rows: exRows } = await client.execute<{ nativeRow: string }>(sql`
        SELECT (to_jsonb(t) - ${textArrayParam(exemptCols)})::text AS "nativeRow"
        FROM ${sql.identifier(tablename)} AS t
        ORDER BY 1
      `);
      columnExemptTablesEffective.set(
        tablename,
        exRows.map((r) => r.nativeRow),
      );
    }
  }

  const [
    { rows: decRows },
    { rows: emailRows },
    { rows: linkRows },
    { rows: searchRows },
  ] = await Promise.all([
    client.execute<EffectiveDecisionSlot>(sql`
        SELECT
          subject,
          channel,
          slot,
          kind,
          ROW(
            field,
            kind,
            value,
            (value IS NULL),
            other,
            "actorKind",
            "actorId",
            "proposalHash"
          )::text AS "effectiveSignature"
        FROM "DecisionCurrentState"
        ORDER BY subject, channel, slot
      `),
    client.execute<{ nativeRow: string }>(sql`
        SELECT (to_jsonb(e) - ARRAY['projectionComputedAt']::text[])::text AS "nativeRow"
        FROM "Email" e
        ORDER BY e.id
      `),
    client.execute<{ nativeRow: string }>(sql`
        SELECT ROW(
          "emailId",
          "purchaseId",
          kind,
          "sourceOrderId",
          "eventId",
          source,
          "acceptedAt",
          changed,
          "ownerEligible"
        )::text AS "nativeRow"
        FROM "EmailPurchaseLink"
        ORDER BY 1
      `),
    client.execute<{ nativeRow: string }>(sql`
        SELECT ROW(
          "entityKind",
          "entityId",
          title,
          subtitle,
          "typeHint",
          aliases,
          keywords,
          body,
          "imageText",
          "normalizedText",
          "nameTags",
          "noteTags",
          "groupProductId",
          "groupRole",
          emoji,
          "coverImageKey",
          facts,
          regexp_replace("fieldFacts"::text, '"computedAt": "[^"]+"', '"computedAt": "<ts>"', 'g'),
          "placementSummary",
          "sourceHash",
          "embeddingTextHash"
        )::text AS "nativeRow"
        FROM "SearchDocument" sd
        WHERE ${notDeleted("sd")}
        ORDER BY sd."entityKind", sd."entityId"
      `),
  ]);

  const decisions = new Map<string, EffectiveDecisionSlot>();
  for (const row of decRows) {
    decisions.set(`${row.subject}\0${row.channel}\0${row.slot}`, row);
  }

  return {
    tables,
    decisions,
    emailEffective: emailRows.map((r) => r.nativeRow),
    emailPurchaseLinksEffective: linkRows.map((r) => r.nativeRow),
    searchDocumentsEffective: searchRows.map((r) => r.nativeRow),
    snapshotTablesEffective,
    columnExemptTablesEffective,
  };
}

/**
 * Exact whole-database diff for REFUSED undos: EVERY table (including receipts,
 * audit rows, decisions, snapshots, and timestamps) must be bit-for-bit identical.
 */
export function diffExactWholeDatabase(
  before: NativeDatabaseSnapshot,
  after: NativeDatabaseSnapshot,
): TableDiff[] {
  const allTables = new Set([...before.tables.keys(), ...after.tables.keys()]);
  const diffs: TableDiff[] = [];
  for (const tableName of [...allTables].sort()) {
    const b = before.tables.get(tableName) ?? [];
    const a = after.tables.get(tableName) ?? [];
    if (b.length === a.length && b.every((val, idx) => val === a[idx])) {
      continue;
    }
    const { added, removed } = diffSortedArrays(b, a);
    if (added.length === 0 && removed.length === 0) continue;
    diffs.push({
      tableName,
      addedCount: added.length,
      removedCount: removed.length,
      sampleAdded: added.slice(0, 2),
      sampleRemoved: removed.slice(0, 2),
    });
  }
  return diffs;
}

function diffSortedArrays(
  before: readonly string[],
  after: readonly string[],
): { added: string[]; removed: string[] } {
  const added: string[] = [];
  const removed: string[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length) {
    const b = before[i]!;
    const a = after[j]!;
    if (b === a) {
      i++;
      j++;
    } else if (b < a) {
      removed.push(b);
      i++;
    } else {
      added.push(a);
      j++;
    }
  }
  while (i < before.length) removed.push(before[i++]!);
  while (j < after.length) added.push(after[j++]!);
  return { added, removed };
}

function diffEffectiveDecisions(
  before: ReadonlyMap<string, EffectiveDecisionSlot>,
  after: ReadonlyMap<string, EffectiveDecisionSlot>,
  allowedDistinctPairs?: ReadonlySet<string>,
): DecisionStateDiff {
  const changedSlots: DecisionStateDiff["changedSlots"] = [];
  const removedSlots: DecisionStateDiff["removedSlots"] = [];
  const unexpectedAddedSlots: DecisionStateDiff["unexpectedAddedSlots"] = [];
  const expectedDistinctSlots: string[] = [];

  const isAllowedDistinct = (cur: EffectiveDecisionSlot) =>
    cur.channel === "identity" &&
    cur.kind === "distinct" &&
    (allowedDistinctPairs === undefined ||
      allowedDistinctPairs.has(`${cur.subject}\0${cur.slot}`));

  for (const [key, prev] of before) {
    const cur = after.get(key);
    if (!cur) {
      removedSlots.push({ slotKey: key, before: prev.effectiveSignature });
    } else if (cur.effectiveSignature !== prev.effectiveSignature) {
      // Undone pair's pre-existing `same` identity decision intentionally becomes `distinct`
      // ONLY for the pairs actually undone.
      if (isAllowedDistinct(cur)) {
        expectedDistinctSlots.push(`${cur.subject}/${cur.slot}`);
      } else {
        changedSlots.push({
          slotKey: key,
          before: prev.effectiveSignature,
          after: cur.effectiveSignature,
        });
      }
    }
  }

  for (const [key, cur] of after) {
    if (before.has(key)) continue;
    if (isAllowedDistinct(cur)) {
      expectedDistinctSlots.push(`${cur.subject}/${cur.slot}`);
    } else if (cur.kind === "release") {
      // Releasing a slot that had no prior decision restores the effective "no decision" state.
      continue;
    } else {
      unexpectedAddedSlots.push({ slotKey: key, kind: cur.kind });
    }
  }

  return {
    changedSlots,
    removedSlots,
    unexpectedAddedSlots,
    expectedDistinctSlots,
  };
}

export function diffDatabaseSnapshots(
  before: NativeDatabaseSnapshot,
  after: NativeDatabaseSnapshot,
  options: {
    expectedUndonePairs?: readonly ExpectedUndonePair[];
  } = {},
): DatabaseDiffReport {
  const allTables = new Set([...before.tables.keys(), ...after.tables.keys()]);
  const unexplained: TableDiff[] = [];
  const explained: TableDiff[] = [];

  for (const tableName of [...allTables].sort()) {
    const b = before.tables.get(tableName) ?? [];
    const a = after.tables.get(tableName) ?? [];
    if (b.length === a.length && b.every((val, idx) => val === a[idx])) {
      continue;
    }
    const { added, removed } = diffSortedArrays(b, a);
    if (added.length === 0 && removed.length === 0) continue;
    const diff: TableDiff = {
      tableName,
      addedCount: added.length,
      removedCount: removed.length,
      sampleAdded: added.slice(0, 2),
      sampleRemoved: removed.slice(0, 2),
    };
    const allowedReason = EXPECTED_POST_UNDO_DIFF_REASONS.get(tableName);
    if (allowedReason) {
      explained.push({ ...diff, reason: allowedReason });
    } else if (
      EFFECTIVE_CONTENT_TABLES.has(tableName) ||
      (before.columnExemptTablesEffective.has(tableName) &&
        after.columnExemptTablesEffective.has(tableName))
    ) {
      // Raw row timestamps/IDs/exempt freshness columns may advance; effective
      // content is checked strictly below and any real diff is unexplained.
      explained.push({
        ...diff,
        reason: `${tableName} timestamps/exempt-freshness (content verified strictly)`,
      });
    } else {
      unexplained.push(diff);
    }
  }

  const checkEffective = (
    label: string,
    beforeRows: readonly string[],
    afterRows: readonly string[],
  ) => {
    const { added, removed } = diffSortedArrays(beforeRows, afterRows);
    if (added.length > 0 || removed.length > 0) {
      unexplained.push({
        tableName: label,
        addedCount: added.length,
        removedCount: removed.length,
        sampleAdded: added.slice(0, 2),
        sampleRemoved: removed.slice(0, 2),
      });
    }
  };
  checkEffective(
    "Email(effective)",
    before.emailEffective,
    after.emailEffective,
  );
  checkEffective(
    "EmailPurchaseLink(effective)",
    before.emailPurchaseLinksEffective,
    after.emailPurchaseLinksEffective,
  );
  checkEffective(
    "SearchDocument(live-effective)",
    before.searchDocumentsEffective,
    after.searchDocumentsEffective,
  );
  for (const tableName of CONTENT_COMPARED_SNAPSHOT_TABLES.keys()) {
    const bRows = before.snapshotTablesEffective.get(tableName);
    const aRows = after.snapshotTablesEffective.get(tableName);
    if (bRows && aRows) {
      checkEffective(`${tableName}(content)`, bRows, aRows);
    }
  }
  for (const [tableName, bRows] of before.columnExemptTablesEffective) {
    const aRows = after.columnExemptTablesEffective.get(tableName);
    if (aRows) {
      checkEffective(`${tableName}(non-freshness)`, bRows, aRows);
    }
  }

  const allowedDistinctPairs = options.expectedUndonePairs
    ? new Set(options.expectedUndonePairs.map(canonicalPairKey))
    : undefined;
  const decisionDiff = diffEffectiveDecisions(
    before.decisions,
    after.decisions,
    allowedDistinctPairs,
  );
  if (
    decisionDiff.changedSlots.length > 0 ||
    decisionDiff.removedSlots.length > 0 ||
    decisionDiff.unexpectedAddedSlots.length > 0
  ) {
    unexplained.push({
      tableName: "DecisionCurrentState(effective)",
      addedCount:
        decisionDiff.changedSlots.length +
        decisionDiff.unexpectedAddedSlots.length,
      removedCount: decisionDiff.removedSlots.length,
      sampleAdded: [
        ...decisionDiff.changedSlots.map(
          (s) => `${s.slotKey}: ${s.before} -> ${s.after}`,
        ),
        ...decisionDiff.unexpectedAddedSlots.map(
          (s) => `${s.slotKey}: ${s.kind}`,
        ),
      ].slice(0, 2),
      sampleRemoved: decisionDiff.removedSlots
        .map((s) => `${s.slotKey}: ${s.before}`)
        .slice(0, 2),
    });
  }

  return { unexplained, explained, decisionDiff };
}

async function readEntityKindCounts(
  db: Database,
): Promise<Record<string, number>> {
  const { rows } = await getDb(db).execute<{ kind: string; n: number }>(
    entityKindLiveCountsSql,
  );
  return Object.fromEntries(rows.map((r) => [r.kind, Number(r.n)]));
}

function diffCounts(
  countsBefore: Record<string, number>,
  countsAfter: Record<string, number>,
): Record<string, { before: number; after: number }> {
  const out: Record<string, { before: number; after: number }> = {};
  const allKinds = new Set([
    ...Object.keys(countsBefore),
    ...Object.keys(countsAfter),
  ]);
  for (const kind of [...allKinds].sort()) {
    const b = countsBefore[kind] ?? 0;
    const a = countsAfter[kind] ?? 0;
    if (b !== a) out[kind] = { before: b, after: a };
  }
  return out;
}

/** Accurate payload byte count including INSERT (`before IS NULL`) and DELETE (`after IS NULL`). */
export async function readReceiptStats(
  db: Database,
  receiptId: string,
): Promise<ReceiptStats> {
  const { rows } = await getDb(db).execute<{
    rawEntryCount: string;
    payloadBytes: string;
    tablesRecorded: string[] | null;
  }>(sql`
    SELECT
      count(*)::text AS "rawEntryCount",
      coalesce(sum(
        coalesce(pg_column_size("before"), 0)
        + coalesce(pg_column_size("after"), 0)
        + coalesce(pg_column_size("pk"), 0)
      ), 0)::text AS "payloadBytes",
      array_agg(DISTINCT "tableName" ORDER BY "tableName") AS "tablesRecorded"
    FROM "WriteReceiptEntry"
    WHERE "receiptId" = ${receiptId}::uuid
  `);
  const row = rows[0];
  return {
    receiptId,
    rawEntryCount: Number(row?.rawEntryCount ?? 0),
    payloadBytes: Number(row?.payloadBytes ?? 0),
    tablesRecorded: row?.tablesRecorded ?? [],
  };
}

/**
 * Whole-database oracle for production wired merge paths:
 * snapshot every table + effective DecisionCurrentState natively in Postgres ->
 * run wired merge directly -> read receipt via `latestUndoableMerge` ->
 * undo via `undoMerge` -> snapshot and diff.
 */
export async function runWiredMergeAndUndo<T>(
  db: Database,
  target: { survivorCode: string; actor: ActorContext },
  mergeFn: () => Promise<T>,
): Promise<RecordedMergeOracleReport<T>> {
  await refreshOracleReadSnapshots(db);
  const before = await snapshotAllPublicTables(db);
  const countsBefore = await readEntityKindCounts(db);

  const mergeResult = await mergeFn();

  const inspection = await runLatestUndoableMerge(db, {
    id: target.survivorCode,
  });
  if (inspection.status !== "undoable") {
    throw new Error(
      `Expected undoable merge for ${target.survivorCode}, got ${inspection.status}: ${"reason" in inspection ? inspection.reason : ""}`,
    );
  }
  const receiptId = inspection.receiptId;
  const header = await readWriteReceiptHeader(db, receiptId);
  const receiptStats = await readReceiptStats(db, receiptId);

  const undoOut = await runUndoMerge(
    db,
    { id: target.survivorCode, receiptId },
    target.actor,
  );
  if (undoOut.status !== "undone") {
    throw new Error(
      `Expected undone status for ${target.survivorCode} (${receiptId}), got ${undoOut.status}: ${undoOut.reason}`,
    );
  }

  await refreshOracleReadSnapshots(db);
  const after = await snapshotAllPublicTables(db);
  const countsAfter = await readEntityKindCounts(db);
  const expectedUndonePairs: ExpectedUndonePair[] =
    header?.entityKind && header.survivorId
      ? header.donorIds.map((donorId) => ({
          entityKind: header.entityKind!,
          survivorId: header.survivorId!,
          donorId,
        }))
      : [];
  const diff = diffDatabaseSnapshots(before, after, { expectedUndonePairs });

  return {
    mergeResult,
    receiptStats,
    undoResult: {
      receiptId: undoOut.receiptId,
      alreadyUndone: undoOut.alreadyUndone,
      restoredRows: undoOut.restoredRows,
      deletedRows: undoOut.deletedRows,
      reinsertedRows: undoOut.reinsertedRows,
      restoredDecisions: undoOut.restoredDecisions,
      appendedDecisions: undoOut.appendedDecisions,
      tablesTouched: receiptStats.tablesRecorded,
    },
    diff,
    entityKindCountDiff: diffCounts(countsBefore, countsAfter),
  };
}
