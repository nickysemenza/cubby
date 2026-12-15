import type { HealthProgress, HealthRun } from "@cubby/schemas/health";
import type {
  LedgerPartyId,
  DeviceInstallId,
  UserId,
} from "@cubby/schemas/identifiers";
import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

import {
  ledgerParty,
  deviceInstall,
} from "~/server/generated/entity-table-definitions.gen";

const owner = () =>
  uuid("memberId")
    .notNull()
    .$type<LedgerPartyId>()
    .references(() => ledgerParty.id);
const sampleKey = () => ({
  memberId: owner(),
  type: text("type").notNull(),
  uuid: uuid("uuid").notNull(),
});
export const healthConnection = pgTable(
  "HealthConnection",
  {
    memberId: owner(),
    installId: uuid("installId")
      .notNull()
      .$type<DeviceInstallId>()
      .references(() => deviceInstall.id),
    userId: text("userId").notNull().$type<UserId>(),
    generation: uuid("generation").notNull(),
    types: text("types").array().notNull(),
    checks: jsonb("checks").$type<HealthProgress["checks"]>(),
    run: jsonb("run").$type<HealthRun>(),
    reportedAt: timestamp("reportedAt"),
    connectedAt: timestamp("connectedAt").notNull().defaultNow(),
    revokedAt: timestamp("revokedAt"),
  },
  (t) => [
    primaryKey({ columns: [t.memberId, t.generation] }),
    index("HealthConnection_install").on(t.installId),
  ],
);
export const healthClientGrant = pgTable(
  "HealthClientGrant",
  {
    memberId: owner(),
    client: text("client").notNull(),
    read: boolean("read").notNull(),
    history: boolean("history").notNull(),
  },
  (t) => [primaryKey({ columns: [t.memberId, t.client] })],
);
export const healthCoverage = pgTable(
  "HealthCoverage",
  {
    memberId: owner(),
    type: text("type").notNull(),
    count: integer("count").notNull().default(0),
    checkedAt: timestamp("checkedAt").notNull(),
    complete: boolean("complete").notNull(),
  },
  (t) => [primaryKey({ columns: [t.memberId, t.type] })],
);
// A deleted UUID retains only its key, preventing a stale device from restoring the value.
export const healthSample = pgTable(
  "HealthSample",
  {
    ...sampleKey(),
    start: timestamp("start"),
    end: timestamp("end"),
    source: text("source"),
    label: text("label"),
    unit: text("unit"),
    value: doublePrecision("value"),
    detail: text("detail"),
    parts: integer("parts").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.memberId, t.type, t.uuid] }),
    index("HealthSample_time").on(t.memberId, t.type, t.start, t.uuid),
  ],
);
export const healthSamplePart = pgTable(
  "HealthSamplePart",
  {
    ...sampleKey(),
    index: integer("index").notNull(),
    data: text("data").notNull(),
  },
  (t) => [primaryKey({ columns: [t.memberId, t.type, t.uuid, t.index] })],
);
