import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { z } from "zod";

import { sqlEnumList } from "~/server/db/sql-enum";

/**
 * The statement kinds `derived_capture` records, plus `sweep`: a pending
 * keyset sweep of one declaration (`compute` = `sweep:<target>`), for a write
 * too broad to refresh by ID.
 */
export const derivedWriteOpSchema = z.enum([
  "insert",
  "update",
  "delete",
  "sweep",
]);

/** Sentinel entityId for table-wide broad invalidations and sweep markers. */
export const DERIVED_BROAD_ENTITY_ID =
  "00000000-0000-0000-0000-000000000000" as const;

/** The `DerivedDirtyTarget.compute` name a pending sweep of a derived target holds. */
export const sweepMarker = (target: string) => `sweep:${target}`;

/** The `DerivedDirtyTarget.compute` name a captured input table write holds. */
export const tableDirtyCompute = (table: string) => `table:${table}`;

/**
 * PK-coalesced dirty targets for derived projections and input-table capture.
 * Replaces append-only `DerivedWrite` flooding: repeated writes to the same
 * `(compute, entityId)` merge in place via `ON CONFLICT DO UPDATE` while
 * advancing a monotonic identity `version` so drains delete only exact
 * observed versions and never drop concurrent re-dirtying writes.
 */
export const derivedDirtyTarget = pgTable(
  "DerivedDirtyTarget",
  {
    compute: text("compute").notNull(),
    entityId: uuid("entityId").notNull(),
    version: bigint("version", { mode: "number" })
      .notNull()
      .generatedAlwaysAsIdentity(),
    op: text("op").$type<z.infer<typeof derivedWriteOpSchema>>().notNull(),
    /** Watched columns changed by UPDATE; NULL when an INSERT/DELETE/broad write happened. */
    columns: text("columns").array(),
    /** Pre-write values of the table's non-`id` match columns, by column. */
    previous: jsonb("previous").$type<Record<string, string[]>>(),
    dirtyAt: timestamp("dirtyAt", { mode: "date" }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.compute, t.entityId] }),
    check(
      "DerivedDirtyTarget_op_check",
      sql`${t.op} IN (${sqlEnumList(derivedWriteOpSchema)})`,
    ),
    index("DerivedDirtyTarget_compute_dirtyAt_idx").on(t.compute, t.dirtyAt),
    index("DerivedDirtyTarget_version_idx").on(t.version),
  ],
);

const xid8 = customType<{ data: string }>({ dataType: () => "xid8" });

/** What the first publication to cover an owner did to its stored checks. */
export const derivedReceiptOutcomeSchema = z.enum([
  "changed",
  "unchanged",
  /** The owner was deleted or merged away when its refresh finished. */
  "removed",
  /** A newer publication that did not see this write already stood. */
  "superseded",
]);

/**
 * One bulk statement `derived_capture` recorded by row, and the owners it
 * reached. Never updated: `DerivedWriteReceiptStatus` adds up its settlements.
 */
export const derivedWriteReceipt = pgTable("DerivedWriteReceipt", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  table: text("table").notNull(),
  columns: text("columns").array().notNull(),
  /** The writing transaction. A publication covers it only if it read after this committed. */
  xid: xid8("xid").notNull(),
  rows: integer("rows").notNull(),
  /** Distinct owners by entity kind. */
  owners: jsonb("owners").$type<Record<string, number>>().notNull(),
  affected: integer("affected").notNull(),
  createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
});

/**
 * An owner a receipt still waits on; settling it deletes the row. No foreign
 * key: only the trigger inserts here, in the receipt's own transaction.
 */
export const derivedWriteReceiptTarget = pgTable(
  "DerivedWriteReceiptTarget",
  {
    entityId: uuid("entityId").notNull(),
    receiptId: bigint("receiptId", { mode: "number" }).notNull(),
    /** A whole-kind sweep retires only targets of its own kind. */
    kind: text("kind").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.entityId, t.receiptId] }),
    index("DerivedWriteReceiptTarget_kind_idx").on(t.kind),
  ],
);

/**
 * The owners of a receipt that one publication settled, by outcome. Each
 * publication adds its own row, so publications never queue behind a shared
 * receipt row. An outcome compares the stored checks before and after the
 * publication, so a change may owe to another write it also covered.
 */
export const derivedWriteReceiptSettlement = pgTable(
  "DerivedWriteReceiptSettlement",
  {
    receiptId: bigint("receiptId", { mode: "number" }).notNull(),
    id: bigint("id", { mode: "number" }).generatedAlwaysAsIdentity(),
    changed: integer("changed").notNull(),
    unchanged: integer("unchanged").notNull(),
    removed: integer("removed").notNull(),
    superseded: integer("superseded").notNull(),
    /**
     * Owners this same publication also settled in an older receipt. Settled
     * owners less `shared`, summed, count each publication once.
     */
    shared: integer("shared").notNull(),
  },
  (t) => [primaryKey({ columns: [t.receiptId, t.id] })],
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
