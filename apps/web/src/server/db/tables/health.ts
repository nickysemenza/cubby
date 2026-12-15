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
  smallint,
  text,
  timestamp,
  uniqueIndex,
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
// One member's history of one type. Readings carry this id in place of both keys.
export const healthStream = pgTable(
  "HealthStream",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    memberId: owner(),
    type: text("type").notNull(),
  },
  (t) => [uniqueIndex("HealthStream_member_type").on(t.memberId, t.type)],
);
const streamId = () =>
  integer("streamId")
    .notNull()
    .references(() => healthStream.id);
// The app, device and unit text that most readings in a stream share.
export const healthOrigin = pgTable(
  "HealthOrigin",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    streamId: streamId(),
    hash: text("hash").notNull(),
    source: text("source").notNull(),
    unit: text("unit"),
    envelope: text("envelope").notNull(),
  },
  (t) => [uniqueIndex("HealthOrigin_stream_hash").on(t.streamId, t.hash)],
);
// A deleted UUID retains only its key, preventing a stale device from restoring the value.
// Columns run widest first so millions of rows carry no padding.
export const healthReading = pgTable(
  "HealthReading",
  {
    uuid: uuid("uuid").notNull(),
    start: timestamp("start"),
    end: timestamp("end"),
    value: doublePrecision("value"),
    streamId: streamId(),
    // No foreign key: it would scan every reading for each origin an erase deletes.
    originId: integer("originId"),
    parts: smallint("parts").notNull().default(0),
    // How `detail` was split; see `detail-codec.ts`.
    flags: smallint("flags").notNull().default(0),
    label: text("label"),
    extra: text("extra"),
  },
  (t) => [
    primaryKey({ columns: [t.streamId, t.uuid] }),
    // Leaves out `uuid`: few readings share a start, so sorting ties costs less than storing it.
    index("HealthReading_time").on(t.streamId, t.start),
  ],
);
export const healthReadingPart = pgTable(
  "HealthReadingPart",
  {
    streamId: streamId(),
    uuid: uuid("uuid").notNull(),
    index: smallint("index").notNull(),
    data: text("data").notNull(),
  },
  (t) => [primaryKey({ columns: [t.streamId, t.uuid, t.index] })],
);
