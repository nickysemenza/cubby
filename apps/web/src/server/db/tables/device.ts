import type { DeviceId } from "@cubby/schemas/identifiers";
import { getTableName, sql } from "drizzle-orm";
import {
  type PgTableExtraConfigValue,
  foreignKey,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { device } from "~/server/generated/entity-table-definitions.gen";

/**
 * Hardware machine identifiers bound to a physical `Device`. Stored as a child
 * list rather than a single column so merging two Devices moves the loser's
 * keys onto the survivor and future installs never re-split.
 */
export const deviceMachineKey = pgTable(
  "DeviceMachineKey",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    deviceId: uuid("deviceId").notNull().$type<DeviceId>(),
    machineKey: text("machineKey").notNull(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: ["DeviceMachineKey", "deviceId", getTableName(device), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.deviceId],
      foreignColumns: [device.id],
    }).onDelete("cascade"),
    uniqueIndex("DeviceMachineKey_machineKey_key").on(table.machineKey),
    index("DeviceMachineKey_deviceId_idx").on(table.deviceId),
  ],
);
