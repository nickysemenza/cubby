import type { InventoryId, TaskId } from "@cubby/schemas/identifiers";
import type { InventoryTagGroup } from "@cubby/schemas/inventory-tags";
import { sql } from "drizzle-orm";
import {
  check,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uuid,
} from "drizzle-orm/pg-core";

import {
  inventoryEntry,
  task,
} from "~/server/generated/entity-table-definitions.gen";

export const inventoryStockCare = pgTable(
  "InventoryStockCare",
  {
    inventoryEntryId: uuid("inventoryEntryId")
      .$type<InventoryId>()
      .primaryKey()
      .references(() => inventoryEntry.id, { onDelete: "cascade" }),
    groups: jsonb("groups").$type<InventoryTagGroup[]>().notNull().default([]),
    notes: text("notes"),
  },
  (table) => [
    check(
      "InventoryStockCare_groups_check",
      sql`jsonb_typeof(${table.groups}) = 'array'`,
    ),
  ],
);

export const inventoryTagTask = pgTable(
  "InventoryTagTask",
  {
    inventoryEntryId: uuid("inventoryEntryId")
      .$type<InventoryId>()
      .notNull()
      .references(() => inventoryEntry.id, { onDelete: "cascade" }),
    tag: text("tag").notNull(),
    taskId: uuid("taskId")
      .$type<TaskId>()
      .notNull()
      .references(() => task.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.inventoryEntryId, table.tag] }),
    index("InventoryTagTask_taskId_idx").on(table.taskId),
  ],
);
