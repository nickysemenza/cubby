import type { DurableObjectStorage } from "@cloudflare/workers-types";
import type { UserId } from "@cubby/schemas/identifiers";
import { and, count, eq, gt, isNull, lt, ne, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";

import {
  CALDAV_COLLECTION_SPEC,
  calDavResourceOwner,
  calendarProjectionSchema,
  type CalDavCollection,
  type CalDavIdentityScope,
  type CalDavResource,
  type CalendarEntity,
  type CalendarIdentity,
} from "~/domains/calendar/server/repo/caldav-types";
import type { StoredCalendarDocument } from "~/domains/calendar/server/repo/contracts";
import migration from "~/domains/calendar/server/repo/migrations/20260907210455_bright_tyger_tiger/migration.sql?raw";
import resetMigration from "~/domains/calendar/server/repo/migrations/20260908023453_watery_tomas/migration.sql?raw";
import receiptMigration from "~/domains/calendar/server/repo/migrations/20261107171347_flashy_lester/migration.sql?raw";
import remindersMigration from "~/domains/calendar/server/repo/migrations/20261204234534_reminders_scopes/migration.sql?raw";
import metadataRefreshMigration from "~/domains/calendar/server/repo/migrations/20261205000000_caldav_metadata_refresh/migration.sql?raw";
import {
  calendarMeta,
  calendarResources,
  calendarDocuments,
  calendarCredentials,
  calendarIdentities,
  calendarUncertainWrites,
} from "~/domains/calendar/server/repo/sql-schema";

import type { IcsFeed } from "../service/ics";

export class CalendarSqlStore {
  private readonly db;
  constructor(storage: DurableObjectStorage) {
    this.db = drizzle(storage, { paramsInErrors: true });
  }

  async migrate() {
    migrate(this.db, {
      migrations: {
        "20260907210455_bright_tyger_tiger": migration,
        "20260908023453_watery_tomas": resetMigration,
        "20261107171347_flashy_lester": receiptMigration,
        "20261204234534_reminders_scopes": remindersMigration,
        "20261205000000_caldav_metadata_refresh": metadataRefreshMigration,
      },
    });
    this.db.insert(calendarMeta).values({ id: 1 }).onConflictDoNothing().run();
  }

  meta() {
    const value = this.db
      .select()
      .from(calendarMeta)
      .where(eq(calendarMeta.id, 1))
      .get();
    if (!value) throw new Error("Calendar storage has not been initialized");
    return value;
  }

  setToken(token: string) {
    this.db
      .update(calendarMeta)
      .set({ token })
      .where(eq(calendarMeta.id, 1))
      .run();
  }

  dirty(reason: string, origin: string) {
    const sequence = this.meta().dirtySequence + 1;
    this.db
      .update(calendarMeta)
      .set({ dirtyReason: reason, dirtySequence: sequence, origin })
      .where(eq(calendarMeta.id, 1))
      .run();
    return sequence;
  }

  clearDirty(sequence: number) {
    this.db
      .update(calendarMeta)
      .set({ dirtyReason: null })
      .where(
        and(eq(calendarMeta.id, 1), eq(calendarMeta.dirtySequence, sequence)),
      )
      .run();
  }

  /** Discard an interrupted staging generation; the published generation stays readable. */
  beginPublication() {
    const generation = this.meta().generation;
    this.db
      .delete(calendarResources)
      .where(ne(calendarResources.generation, generation))
      .run();
    return generation + 1;
  }

  stageResources(generation: number, resources: CalDavResource[]) {
    this.assertNextGeneration(generation);
    this.db.transaction((tx) => {
      for (const resource of resources)
        tx.insert(calendarResources)
          .values(resourceRow(generation, resource))
          .run();
    });
  }

  /**
   * Publish a committed write without rebuilding unrelated collections or feeds:
   * every placement of the record is replaced, so an event and its reminders move together.
   */
  publishWrite(
    written: { collection: CalDavCollection; identity: CalendarIdentity },
    resources: CalDavResource[],
  ) {
    this.db.transaction(() => {
      const generation = this.meta().generation;
      this.db
        .delete(calendarResources)
        .where(
          and(
            eq(calendarResources.generation, generation),
            eq(calendarResources.shortcode, written.identity.shortcode),
          ),
        )
        .run();
      for (const resource of resources)
        this.db
          .insert(calendarResources)
          .values(resourceRow(generation, resource))
          .run();
      if (!this.rememberIdentity(written.identity))
        throw new Error("Calendar identity conflicts with the committed write");
      this.clearUncertainWrite(written.collection, written.identity.filename);
      this.db
        .update(calendarMeta)
        .set({ changeSeq: sql`${calendarMeta.changeSeq} + 1` })
        .where(eq(calendarMeta.id, 1))
        .run();
    });
  }

  private assertNextGeneration(generation: number) {
    if (generation !== this.meta().generation + 1)
      throw new Error("Calendar publication generation is no longer current");
  }

  publish(
    generation: number,
    documents: Record<IcsFeed, StoredCalendarDocument>,
    origin: string,
  ) {
    this.assertNextGeneration(generation);
    this.db.transaction((tx) => {
      // Keep identity publication atomic without materializing every identity in JS.
      tx.insert(calendarIdentities)
        .select(
          tx
            .select({
              scope: calendarResources.scope,
              shortcode: calendarResources.shortcode,
              entity: sql<
                CalendarIdentity["entity"]
              >`json_extract(${calendarResources.projection}, '$.entity')`.as(
                "entity",
              ),
              filename: calendarResources.filename,
              uid: calendarResources.uid,
            })
            .from(calendarResources)
            // SQLite INSERT/SELECT/ON CONFLICT requires a WHERE to disambiguate ON.
            .where(eq(calendarResources.generation, generation)),
        )
        .onConflictDoNothing({
          target: [calendarIdentities.scope, calendarIdentities.shortcode],
        })
        .run();
      for (const [feed, document] of Object.entries(documents)) {
        const value = { feed, ...document, revision: generation };
        tx.insert(calendarDocuments)
          .values(value)
          .onConflictDoUpdate({ target: calendarDocuments.feed, set: value })
          .run();
      }
      tx.update(calendarMeta)
        .set({
          generation,
          generatedAt: documents.all.generatedAt,
          origin,
          refreshFailedAt: null,
          changeSeq: sql`${calendarMeta.changeSeq} + 1`,
        })
        .where(eq(calendarMeta.id, 1))
        .run();
      tx.delete(calendarResources)
        .where(ne(calendarResources.generation, generation))
        .run();
    });
    return generation;
  }

  /** The SQL range clauses exclude undated rows; reminder queries filter in memory. */
  list(
    collection: CalDavCollection,
    actorId: UserId,
    range?: { start?: string; end?: string },
  ): CalDavResource[] {
    return this.db
      .select()
      .from(calendarResources)
      .where(
        and(
          this.visible(collection, actorId),
          range?.start ? gt(calendarResources.end, range.start) : undefined,
          range?.end ? lt(calendarResources.start, range.end) : undefined,
        ),
      )
      .orderBy(calendarResources.filename)
      .all()
      .map(decodeResource);
  }

  get(
    collection: CalDavCollection,
    filename: string,
    actorId: UserId,
  ): CalDavResource | null {
    const row = this.db
      .select()
      .from(calendarResources)
      .where(
        and(
          this.visible(collection, actorId),
          eq(calendarResources.filename, filename),
        ),
      )
      .get();
    return row ? decodeResource(row) : null;
  }

  /** Disjoint reminder visibility: mine sees assigned rows; others sees everyone else plus unassigned. */
  private visible(collection: CalDavCollection, actorId: UserId) {
    const { visibility } = CALDAV_COLLECTION_SPEC[collection];
    return and(
      eq(calendarResources.generation, this.meta().generation),
      eq(calendarResources.collection, collection),
      visibility === "mine"
        ? eq(calendarResources.ownerUserId, actorId)
        : visibility === "others"
          ? or(
              isNull(calendarResources.ownerUserId),
              ne(calendarResources.ownerUserId, actorId),
            )
          : undefined,
    );
  }

  ctag() {
    const { generation, changeSeq } = this.meta();
    return `${generation}-${changeSeq}`;
  }

  byUid(uid: string) {
    return this.db
      .select()
      .from(calendarIdentities)
      .where(eq(calendarIdentities.uid, uid))
      .get();
  }

  counts() {
    const rows = this.db
      .select({ collection: calendarResources.collection, total: count() })
      .from(calendarResources)
      .where(eq(calendarResources.generation, this.meta().generation))
      .groupBy(calendarResources.collection)
      .all();
    const counts = {
      tasks: 0,
      completedTasks: 0,
      meals: 0,
      reminders: 0,
      myReminders: 0,
    };
    for (const row of rows)
      counts[CALDAV_COLLECTION_SPEC[row.collection].countKey] = row.total;
    return counts;
  }

  document(feed: IcsFeed): StoredCalendarDocument | null {
    return (
      this.db
        .select()
        .from(calendarDocuments)
        .where(eq(calendarDocuments.feed, feed))
        .get() ?? null
    );
  }

  credential(owner: string) {
    return this.db
      .select()
      .from(calendarCredentials)
      .where(eq(calendarCredentials.owner, owner))
      .get();
  }
  credentialByUsername(username: string) {
    return this.db
      .select()
      .from(calendarCredentials)
      .where(eq(calendarCredentials.username, username))
      .get();
  }
  setCredential(value: typeof calendarCredentials.$inferInsert) {
    this.db
      .insert(calendarCredentials)
      .values(value)
      .onConflictDoUpdate({ target: calendarCredentials.owner, set: value })
      .run();
  }
  revokeCredential(owner: string) {
    this.db
      .delete(calendarCredentials)
      .where(eq(calendarCredentials.owner, owner))
      .run();
  }

  identityFor(
    scope: CalDavIdentityScope,
    shortcode: CalendarIdentity["shortcode"],
  ): CalendarIdentity | undefined {
    return this.db
      .select()
      .from(calendarIdentities)
      .where(
        and(
          eq(calendarIdentities.scope, scope),
          eq(calendarIdentities.shortcode, shortcode),
        ),
      )
      .get();
  }
  rememberIdentity(identity: CalendarIdentity) {
    const existing = this.identityFor(identity.scope, identity.shortcode);
    if (existing)
      return (
        existing.entity === identity.entity &&
        existing.filename === identity.filename &&
        existing.uid === identity.uid
      );
    if (
      this.byUid(identity.uid) ||
      this.identityAt(identity.scope, identity.entity, identity.filename)
    )
      return false;
    this.db
      .insert(calendarIdentities)
      .values(identity)
      .onConflictDoNothing({
        target: [calendarIdentities.scope, calendarIdentities.shortcode],
      })
      .run();
    return true;
  }
  identityAt(
    scope: CalDavIdentityScope,
    entity: CalendarEntity,
    filename: string,
  ) {
    return this.db
      .select()
      .from(calendarIdentities)
      .where(
        and(
          eq(calendarIdentities.scope, scope),
          eq(calendarIdentities.entity, entity),
          eq(calendarIdentities.filename, filename),
        ),
      )
      .get();
  }
  uncertainWrites() {
    return this.db.select().from(calendarUncertainWrites).all();
  }
  startWrite(value: typeof calendarUncertainWrites.$inferInsert) {
    this.db.insert(calendarUncertainWrites).values(value).run();
  }
  prepareWriteReceipt(
    collection: CalDavCollection,
    filename: string,
    receipt: { auditId: string; shortcode: string },
  ) {
    this.db
      .update(calendarUncertainWrites)
      .set(receipt)
      .where(uncertainWriteAt(collection, filename))
      .run();
  }
  clearUncertainWrite(collection: CalDavCollection, filename: string) {
    this.db
      .delete(calendarUncertainWrites)
      .where(uncertainWriteAt(collection, filename))
      .run();
  }
  refreshFailed() {
    this.db
      .update(calendarMeta)
      .set({ refreshFailedAt: new Date().toISOString() })
      .where(eq(calendarMeta.id, 1))
      .run();
  }
}

/** A marker blocks one resource path within its identity scope. */
function uncertainWriteAt(collection: CalDavCollection, filename: string) {
  const { scope, entity } = CALDAV_COLLECTION_SPEC[collection];
  return and(
    eq(calendarUncertainWrites.scope, scope),
    eq(calendarUncertainWrites.entity, entity),
    eq(calendarUncertainWrites.filename, filename),
  );
}

function resourceRow(
  generation: number,
  resource: CalDavResource,
): typeof calendarResources.$inferInsert {
  return {
    generation,
    collection: resource.collection,
    filename: resource.filename,
    uid: resource.uid,
    shortcode: resource.projection.id,
    scope: CALDAV_COLLECTION_SPEC[resource.collection].scope,
    ownerUserId: calDavResourceOwner(resource.collection, resource.projection),
    body: resource.body,
    etag: resource.etag,
    start: resource.start,
    end: resource.end,
    projection: JSON.stringify(resource.projection),
  };
}

function decodeResource(
  row: typeof calendarResources.$inferSelect,
): CalDavResource {
  return {
    collection: row.collection,
    filename: row.filename,
    uid: row.uid,
    body: row.body,
    etag: row.etag,
    start: row.start,
    end: row.end,
    projection: calendarProjectionSchema.parse(JSON.parse(row.projection)),
  };
}
