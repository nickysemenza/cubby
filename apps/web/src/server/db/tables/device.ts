import type { DeviceId } from "@cubby/schemas/identifiers";
import {
  type PgTableExtraConfigValue,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { namedFk, pkUuid } from "~/server/db/schema-primitives";
import { device } from "~/server/generated/entity-table-definitions.gen";

/**
 * Hardware machine identifiers bound to a physical `Device`. Stored as a child
 * list rather than a single column so merging two Devices moves the loser's
 * keys onto the survivor and future installs never re-split.
 */
export const deviceMachineKey = pgTable(
  "DeviceMachineKey",
  {
    id: pkUuid(),
    deviceId: uuid("deviceId").notNull().$type<DeviceId>(),
    machineKey: text("machineKey").notNull(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    namedFk(table.deviceId, device.id).onDelete("cascade"),
    uniqueIndex("DeviceMachineKey_machineKey_key").on(table.machineKey),
    index("DeviceMachineKey_deviceId_idx").on(table.deviceId),
  ],
);
