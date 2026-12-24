import {
  integer,
  sqliteTable,
  text,
  primaryKey,
  uniqueIndex,
  index,
} from "drizzle-orm/sqlite-core";

import type {
  CalDavCollection,
  CalDavIdentityScope,
  CalendarEntity,
} from "./caldav-types";

export const calendarMeta = sqliteTable("calendar_meta", {
  id: integer("id").primaryKey(),
  token: text("token"),
  generation: integer("generation").notNull().default(0),
  generatedAt: text("generated_at"),
  origin: text("origin"),
  dirtyReason: text("dirty_reason"),
  refreshFailedAt: text("refresh_failed_at"),
  dirtySequence: integer("dirty_sequence").notNull().default(0),
  /** Bumped by every publication and write; backs the collection CTag. */
  changeSeq: integer("change_seq").notNull().default(0),
});
export const calendarResources = sqliteTable(
  "calendar_resources",
  {
    generation: integer("generation").notNull(),
    collection: text("collection").$type<CalDavCollection>().notNull(),
    filename: text("filename").notNull(),
    uid: text("uid").notNull(),
    shortcode: text("shortcode").notNull(),
    scope: text("scope")
      .$type<CalDavIdentityScope>()
      .notNull()
      .default("vevent"),
    /** The assignee's login for a per-user collection row. */
    ownerUserId: text("owner_user_id"),
    body: text("body").notNull(),
    /** UTF-8 byte length of `body`, avoiding body/projection reads during PROPFIND. */
    byteLength: integer("byte_length").notNull().default(0),
    etag: text("etag").notNull(),
    // Undated reminders have no bounds.
    start: text("start"),
    end: text("end"),
    projection: text("projection").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.generation, table.collection, table.filename],
    }),
    uniqueIndex("calendar_resource_uid").on(table.generation, table.uid),
    // One record can appear once per scope: as an event, a reminder, and a personal reminder.
    uniqueIndex("calendar_resource_entity").on(
      table.generation,
      table.scope,
      table.shortcode,
    ),
    index("calendar_resource_dates").on(
      table.generation,
      table.collection,
      table.start,
      table.end,
    ),
    index("calendar_resource_propfind").on(
      table.generation,
      table.collection,
      table.filename,
      table.ownerUserId,
      table.etag,
      table.byteLength,
    ),
  ],
);
export const calendarDocuments = sqliteTable("calendar_documents", {
  feed: text("feed").primaryKey(),
  body: text("body").notNull(),
  etag: text("etag").notNull(),
  generatedAt: text("generated_at").notNull(),
  revision: integer("revision").notNull(),
  itemCount: integer("item_count").notNull(),
});
export const calendarCredentials = sqliteTable("calendar_credentials", {
  owner: text("owner").primaryKey(),
  username: text("username").notNull().unique(),
  hash: text("hash").notNull(),
  createdAt: text("created_at").notNull(),
});
// Durable identities are independent of replaceable publication generations.
export const calendarIdentities = sqliteTable(
  "calendar_identities",
  {
    scope: text("scope")
      .$type<CalDavIdentityScope>()
      .notNull()
      .default("vevent"),
    shortcode: text("shortcode").notNull(),
    entity: text("entity").$type<CalendarEntity>().notNull(),
    filename: text("filename").notNull(),
    uid: text("uid").notNull().unique(),
  },
  (table) => [
    primaryKey({ columns: [table.scope, table.shortcode] }),
    uniqueIndex("calendar_identity_path").on(
      table.scope,
      table.entity,
      table.filename,
    ),
  ],
);

// A marker retains identity and exact commit evidence, never a replayable mutation.
export const calendarUncertainWrites = sqliteTable(
  "calendar_uncertain_writes",
  {
    scope: text("scope")
      .$type<CalDavIdentityScope>()
      .notNull()
      .default("vevent"),
    entity: text("entity").$type<CalendarEntity>().notNull(),
    collection: text("collection").$type<CalDavCollection>().notNull(),
    filename: text("filename").notNull(),
    uid: text("uid").notNull().unique(),
    shortcode: text("shortcode"),
    startedAt: text("started_at").notNull(),
    auditId: text("audit_id"),
  },
  (table) => [
    primaryKey({ columns: [table.scope, table.entity, table.filename] }),
  ],
);
