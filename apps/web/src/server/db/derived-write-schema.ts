import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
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
