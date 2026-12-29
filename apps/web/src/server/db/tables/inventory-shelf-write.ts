import type { UserId } from "@cubby/schemas/identifiers";
import { jsonb, pgTable, primaryKey, text, uuid } from "drizzle-orm/pg-core";

import { user } from "../auth.schema";

export const inventoryShelfWriteReceipt = pgTable(
  "InventoryShelfWriteReceipt",
  {
    userId: text("userId")
      .$type<UserId>()
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    requestId: uuid("requestId").notNull(),
    fingerprint: text("fingerprint").notNull(),
    result: jsonb("result").notNull(),
    // Only edit receipts carry an inverse. Undo consumes it atomically.
    inverse: jsonb("inverse"),
  },
  (table) => [primaryKey({ columns: [table.userId, table.requestId] })],
);
