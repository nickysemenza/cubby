import type { InventoryId, TaskId } from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";
import { bigint, check, pgTable, text, uuid } from "drizzle-orm/pg-core";

import {
  inventoryEntry,
  task,
} from "~/server/generated/entity-table-definitions.gen";

export const inventoryWardrobeCare = pgTable(
  "InventoryWardrobeCare",
  {
    inventoryEntryId: uuid("inventoryEntryId")
      .$type<InventoryId>()
      .primaryKey()
      .references(() => inventoryEntry.id, { onDelete: "cascade" }),
    tailoringOnlyCount: bigint("tailoringOnlyCount", {
      mode: "number",
    }).notNull(),
    discardOnlyCount: bigint("discardOnlyCount", { mode: "number" }).notNull(),
    bothCount: bigint("bothCount", { mode: "number" }).notNull(),
    fitNotes: text("fitNotes"),
    reminderTaskId: uuid("reminderTaskId")
      .$type<TaskId>()
      .references(() => task.id, { onDelete: "set null" }),
  },
  (table) => [
    check(
      "InventoryWardrobeCare_count_check",
      sql`${table.tailoringOnlyCount} >= 0 AND ${table.discardOnlyCount} >= 0 AND ${table.bothCount} >= 0`,
    ),
    check(
      "InventoryWardrobeCare_reminder_check",
      sql`${table.reminderTaskId} IS NULL OR ${table.tailoringOnlyCount} > 0 OR ${table.bothCount} > 0`,
    ),
  ],
);
