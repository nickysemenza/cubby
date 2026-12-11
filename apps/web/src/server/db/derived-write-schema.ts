import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  jsonb,
  pgTable,
  smallint,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { z } from "zod";

import { sqlEnumList } from "~/server/db/sql-enum";

/**
 * The statement kinds `derived_capture` records, plus `sweep`: a pending
 * keyset sweep of one declaration (`table` = `sweep:<target>`), for a write
 * too broad to refresh by ID.
 */
export const derivedWriteOpSchema = z.enum([
  "insert",
  "update",
  "delete",
  "sweep",
]);

/**
 * One statement's write to a declared derived input, appended by the
 * `derived_capture` trigger (`tooling/db-ddl/derived-capture-ddl.ts`) in the
 * writer's own transaction and removed once the drain has refreshed what it
 * reaches. A pending row marks every value that reads its table stale.
 */
/** The `DerivedWrite.table` name a pending sweep of a derived target holds. */
export const sweepMarker = (target: string) => `sweep:${target}`;

export const derivedWrite = pgTable(
  "DerivedWrite",
  {
    seq: bigint("seq", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    table: text("table").notNull(),
    op: text("op").$type<z.infer<typeof derivedWriteOpSchema>>().notNull(),
    /** Written row IDs; NULL when one statement wrote too many to target. */
    ids: uuid("ids").array(),
    /** Watched columns an UPDATE changed; NULL for INSERT and DELETE. */
    columns: text("columns").array(),
    /** Pre-write values of the table's non-`id` match columns, by column. */
    previous: jsonb("previous").$type<Record<string, string[]>>(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  },
  (t) => [
    check(
      "DerivedWrite_op_check",
      sql`${t.op} IN (${sqlEnumList(derivedWriteOpSchema)})`,
    ),
    index("DerivedWrite_table_idx").on(t.table),
  ],
);

/** The single drain lease: one drain refreshes captured writes at a time. */
export const derivedDrain = pgTable(
  "DerivedDrain",
  {
    id: smallint("id").primaryKey().default(1),
    holder: uuid("holder"),
    leasedUntil: timestamp("leasedUntil", { mode: "date" }),
  },
  (t) => [check("DerivedDrain_singleton_check", sql`${t.id} = 1`)],
);
