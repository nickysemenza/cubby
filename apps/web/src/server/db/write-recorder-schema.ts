import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { z } from "zod";

import { sqlEnumList } from "~/server/db/sql-enum";

const writeReceiptOpSchema = z.enum(["INSERT", "UPDATE", "DELETE"]);
export type WriteReceiptOp = z.infer<typeof writeReceiptOpSchema>;

/**
 * Seal-time digest of every recorded row referencing the receipt's merge
 * targets (survivor and donors) across declared incoming edges.
 *
 * Stored privately on `WriteReceipt` so undo can refuse when a later edit or
 * newly added referencing row (which the merge itself never touched) changed
 * state, and name the exact offending records.
 */
export type WriteReceiptReferenceDigestTarget = {
  entityKind: string;
  entityId: string;
};

export type WriteReceiptReferenceDigestRow = {
  tableName: string;
  pk: Record<string, unknown>;
  hash: string;
};

export type WriteReceiptReferenceDigest = {
  version: 1;
  targets: WriteReceiptReferenceDigestTarget[];
  rows: WriteReceiptReferenceDigestRow[];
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
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    sealedAt: timestamp("sealedAt", { mode: "date" }),
    undoneAt: timestamp("undoneAt", { mode: "date" }),
    parentReceiptId: uuid("parentReceiptId"),
    section: text("section"),
    entityKind: text("entityKind"),
    survivorId: uuid("survivorId"),
    donorIds: jsonb("donorIds").$type<string[]>(),
    referenceDigest:
      jsonb("referenceDigest").$type<WriteReceiptReferenceDigest>(),
    actorKind: text("actorKind"),
    actorId: text("actorId"),
  },
  (t) => [
    index("WriteReceipt_survivor_idx").on(
      t.entityKind,
      t.survivorId,
      t.createdAt.desc(),
    ),
    index("WriteReceipt_live_idx")
      .on(t.createdAt)
      .where(sql`${t.undoneAt} IS NULL AND ${t.sealedAt} IS NOT NULL`),
  ],
);

/**
 * Per-row change captured by `cubby_write_record()` when `cubby.write_receipt`
 * is active. For `UPDATE`, `before` and `after` contain only changed columns;
 * for `INSERT`, `after` holds the inserted row; for `DELETE`, `before` holds
 * the deleted row.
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
  },
  (t) => [
    primaryKey({ columns: [t.receiptId, t.seq] }),
    check(
      "WriteReceiptEntry_op_check",
      sql`${t.op} IN (${sqlEnumList(writeReceiptOpSchema)})`,
    ),
    index("WriteReceiptEntry_row_idx").on(t.tableName, t.pk, t.receiptId),
  ],
);
