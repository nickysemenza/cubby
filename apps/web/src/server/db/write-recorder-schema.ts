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

const referenceDigestTargetSchema = z.strictObject({
  entityKind: z.string().min(1),
  entityId: z.string().min(1),
});
const dependentScopeSchema = z.strictObject({
  parentTable: z.string().min(1),
  parentIds: z.array(z.string().min(1)),
});
const referenceDigestRowSchema = z.strictObject({
  tableName: z.string().min(1),
  pkKey: z.string(),
  entityId: z.string().nullable().optional(),
  hash: z.string().min(1),
});
export const writeReceiptReferenceDigestSchema = z.strictObject({
  version: z.literal(WRITE_RECORDER_VERSION),
  targets: z.array(referenceDigestTargetSchema),
  dependentScopes: z.array(dependentScopeSchema),
  rows: z.array(referenceDigestRowSchema),
});
export type WriteReceiptReferenceDigestTarget = z.infer<
  typeof referenceDigestTargetSchema
>;
export type WriteReceiptDependentScope = z.infer<typeof dependentScopeSchema>;
export type WriteReceiptReferenceDigestRow = z.infer<
  typeof referenceDigestRowSchema
>;
export type WriteReceiptReferenceDigest = z.infer<
  typeof writeReceiptReferenceDigestSchema
>;

const writeReceiptSealedDecisionSlotSchema = z.strictObject({
  subject: z.string().min(1),
  channel: z.string().min(1),
  slot: z.string(),
  sealedWinnerId: z.uuid().nullable(),
  priorDecisionId: z.uuid().nullable().optional(),
  inserted: z.boolean().optional(),
  rekeyOld: z.boolean().optional(),
  rekeyNew: z.boolean().optional(),
});
export const writeReceiptSealedDecisionSlotsSchema = z.array(
  writeReceiptSealedDecisionSlotSchema,
);
export type WriteReceiptSealedDecisionSlot = z.infer<
  typeof writeReceiptSealedDecisionSlotSchema
>;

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
