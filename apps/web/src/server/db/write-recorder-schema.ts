import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { z } from "zod";

import { sqlEnumList } from "~/server/db/sql-enum";

export const WRITE_RECORDER_VERSION = 1;

const writeReceiptOpSchema = z.enum(["INSERT", "UPDATE", "DELETE"]);
export type WriteReceiptOp = z.infer<typeof writeReceiptOpSchema>;

export type WriteReceiptReferenceDigestTarget = {
  entityKind: string;
  entityId: string;
};

export type WriteReceiptDependentScope = {
  parentTable: string;
  parentIds: string[];
};

export type WriteReceiptReferenceDigestRow = {
  tableName: string;
  pkKey: string;
  entityId?: string | null;
  hash: string;
};

/**
 * Seal-time digest of every recorded row referencing the receipt's merge
 * targets (across `INCOMING_EDGES` and declared non-id dependencies) plus any
 * column-triggered dependent rows (such as `InventoryStockCare`,
 * `InventoryTagTask`, and linked `Task`s when `InventoryEntry` quantity
 * changes). Hashes are computed natively inside PostgreSQL.
 */
export type WriteReceiptReferenceDigest = {
  version: 1;
  targets: WriteReceiptReferenceDigestTarget[];
  dependentScopes: WriteReceiptDependentScope[];
  rows: WriteReceiptReferenceDigestRow[];
};

/**
 * Seal-time effective winner for every `Decision` slot touched by a receipt:
 * inserted slots, both old and new scopes of physically updated rows, undone
 * identity pairs, and assignment slots for changed recorded entity columns.
 */
export type WriteReceiptSealedDecisionSlot = {
  subject: string;
  channel: string;
  slot: string;
  /** Seal-time `DecisionCurrentState.decisionId` (or `null` when no winner existed). */
  sealedWinnerId: string | null;
  /** For slots where this receipt inserted a Decision, the prior winner before those inserts. */
  priorDecisionId?: string | null;
  /** Whether this receipt inserted at least one Decision row on this slot. */
  inserted?: boolean;
  /** Whether this slot is the post-rekey destination scope of a physical Decision update. */
  rekeyNew?: boolean;
};

/** Links a compensating Decision appended by undo back to the winner it restored. */
export type WriteReceiptUndoDecisionLink = {
  subject: string;
  channel: string;
  slot: string;
  appendedDecisionId: string;
  restoredDecisionId: string | null;
};

/**
 * One sealed transaction-scoped write receipt. Row images live privately in
 * `WriteReceiptEntry` and are never returned by ordinary audit-log reads; an
 * audit entry links to this row only by `id`.
 */
export const writeReceipt = pgTable(
  "WriteReceipt",
  {
    id: uuid("id").primaryKey(),
    seq: bigint("seq", { mode: "number" })
      .notNull()
      .generatedAlwaysAsIdentity(),
    recorderVersion: integer("recorderVersion")
      .notNull()
      .default(WRITE_RECORDER_VERSION),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    sealedAt: timestamp("sealedAt", { mode: "date" }),
    undoneAt: timestamp("undoneAt", { mode: "date" }),
    parentReceiptId: uuid("parentReceiptId"),
    section: text("section"),
    entityKind: text("entityKind"),
    survivorId: uuid("survivorId"),
    donorIds: jsonb("donorIds").$type<string[]>(),
    entryCount: integer("entryCount"),
    referenceDigest:
      jsonb("referenceDigest").$type<WriteReceiptReferenceDigest>(),
    sealedDecisions:
      jsonb("sealedDecisions").$type<WriteReceiptSealedDecisionSlot[]>(),
    undoDecisionLinks:
      jsonb("undoDecisionLinks").$type<WriteReceiptUndoDecisionLink[]>(),
    actorKind: text("actorKind"),
    actorId: text("actorId"),
  },
  (t) => [
    uniqueIndex("WriteReceipt_seq_unique").on(t.seq),
    index("WriteReceipt_survivor_idx").on(
      t.entityKind,
      t.survivorId,
      t.seq.desc(),
    ),
    index("WriteReceipt_live_idx")
      .on(t.seq)
      .where(sql`${t.undoneAt} IS NULL AND ${t.sealedAt} IS NOT NULL`),
  ],
);

/**
 * Per-row change captured by `cubby_write_record()` when `cubby.write_receipt`
 * is active. For `UPDATE`, `before` and `after` contain only changed columns;
 * for `INSERT`, `after` holds the inserted row; for `DELETE`, `before` holds
 * the deleted row. `beforeJsonNulls`/`afterJsonNulls` list any `json`/`jsonb`
 * columns holding JSON `null` (distinct from SQL `NULL`).
 */
export const writeReceiptEntry = pgTable(
  "WriteReceiptEntry",
  {
    receiptId: uuid("receiptId")
      .notNull()
      .references(() => writeReceipt.id, { onDelete: "cascade" }),
    seq: bigint("seq", { mode: "number" })
      .notNull()
      .generatedAlwaysAsIdentity(),
    tableName: text("tableName").notNull(),
    pk: jsonb("pk").$type<Record<string, unknown>>().notNull(),
    op: text("op").$type<WriteReceiptOp>().notNull(),
    before: jsonb("before").$type<Record<string, unknown> | null>(),
    after: jsonb("after").$type<Record<string, unknown> | null>(),
    beforeJsonNulls: text("beforeJsonNulls").array(),
    afterJsonNulls: text("afterJsonNulls").array(),
  },
  (t) => [
    primaryKey({ columns: [t.receiptId, t.seq] }),
    check(
      "WriteReceiptEntry_op_check",
      sql`${t.op} IN (${sqlEnumList(writeReceiptOpSchema)})`,
    ),
    index("WriteReceiptEntry_row_idx").on(
      t.tableName,
      sql`md5(${t.pk}::text)`,
      t.receiptId,
    ),
  ],
);
