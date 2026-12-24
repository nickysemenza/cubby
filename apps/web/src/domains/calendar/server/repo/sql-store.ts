import type { DurableObjectStorage } from "@cloudflare/workers-types";
import type { UserId } from "@cubby/schemas/identifiers";
import { and, count, eq, gt, isNull, lt, ne, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";

import type { IcsFeed } from "../service/ics";
import {
  CALDAV_COLLECTION_SPEC,
  calDavResourceOwner,
  calendarProjectionSchema,
  type CalDavCollection,
  type CalDavIdentityScope,
  type CalDavResource,
  type CalendarEntity,
  type CalendarIdentity,
} from "./caldav-types";
import type { StoredCalendarDocument } from "./contracts";
import migration from "./migrations/20260907210455_bright_tyger_tiger/migration.sql?raw";
import resetMigration from "./migrations/20260908023453_watery_tomas/migration.sql?raw";
import receiptMigration from "./migrations/20261107171347_flashy_lester/migration.sql?raw";
import remindersMigration from "./migrations/20261204234534_reminders_scopes/migration.sql?raw";
import metadataRefreshMigration from "./migrations/20261205000000_caldav_metadata_refresh/migration.sql?raw";
import byteLengthMigration from "./migrations/20261224000000_caldav_byte_length/migration.sql?raw";
import {
  calendarMeta,
  calendarResources,
  calendarDocuments,
  calendarCredentials,
  calendarIdentities,
  calendarUncertainWrites,
} from "./sql-schema";

const textEncoder = new TextEncoder();

export interface CalDavResourceMetadata {
  filename: string;
  etag: string;
  byteLength: number;
}

export class CalendarSqlStore {
  private readonly db;
  private stagedPublication: {
    generation: number;
    resources: CalDavResource[];
  } | null = null;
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
        "20261224000000_caldav_byte_length": byteLengthMigration,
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

  /** Start buffering incoming resources in memory; SQLite stays untouched until publish(). */
  beginPublication() {
    const current = this.meta().generation;
    const generation = current === 0 ? 1 : current;
    this.stagedPublication = { generation, resources: [] };
    return generation;
  }

  stageResources(generation: number, resources: CalDavResource[]) {
    if (this.stagedPublication?.generation !== generation)
      throw new Error("Calendar publication generation is no longer current");
    this.stagedPublication.resources.push(...resources);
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

  publish(
    generation: number,
    documents: Record<IcsFeed, StoredCalendarDocument>,
    origin: string,
  ) {
    if (this.stagedPublication?.generation !== generation)
      throw new Error("Calendar publication generation is no longer current");
    const incoming = this.stagedPublication.resources;
    this.stagedPublication = null;

    this.db.transaction((tx) => {
      const meta = this.meta();
      const isFirstPublish = meta.generation === 0;
      const liveGeneration = isFirstPublish ? 1 : meta.generation;
      if (generation !== liveGeneration)
        throw new Error("Calendar publication generation is no longer current");

      const existingRows = isFirstPublish
        ? []
        : tx
            .select({
              collection: calendarResources.collection,
              filename: calendarResources.filename,
              uid: calendarResources.uid,
              shortcode: calendarResources.shortcode,
              scope: calendarResources.scope,
              ownerUserId: calendarResources.ownerUserId,
              etag: calendarResources.etag,
              start: calendarResources.start,
              end: calendarResources.end,
            })
            .from(calendarResources)
            .where(eq(calendarResources.generation, liveGeneration))
            .all();

      const existingByKey = new Map(
        existingRows.map((row) => [
          resourceKey(row.collection, row.filename),
          row,
        ]),
      );
      const seenKeys = new Set<string>();
      const toDelete: Array<{
        collection: CalDavCollection;
        filename: string;
      }> = [];
      const toUpdate: CalDavResource[] = [];
      const toInsert: CalDavResource[] = [];

      for (const resource of incoming) {
        const key = resourceKey(resource.collection, resource.filename);
        if (seenKeys.has(key)) {
          // Let SQLite's primary key reject duplicate incoming resources atomically.
          toInsert.push(resource);
          continue;
        }
        seenKeys.add(key);
        const existing = existingByKey.get(key);
        if (!existing) {
          toInsert.push(resource);
          continue;
        }
        const scope = CALDAV_COLLECTION_SPEC[resource.collection].scope;
        const ownerUserId = calDavResourceOwner(
          resource.collection,
          resource.projection,
        );
        if (
          existing.uid !== resource.uid ||
          existing.shortcode !== resource.projection.id ||
          existing.scope !== scope
        ) {
          // Identity columns changed: delete before insert to avoid unique index swaps.
          toDelete.push({
            collection: existing.collection,
            filename: existing.filename,
          });
          toInsert.push(resource);
        } else if (
          existing.etag !== resource.etag ||
          existing.ownerUserId !== ownerUserId ||
          existing.start !== resource.start ||
          existing.end !== resource.end
        ) {
          toUpdate.push(resource);
        }
      }

      for (const [key, row] of existingByKey) {
        if (!seenKeys.has(key)) {
          toDelete.push({ collection: row.collection, filename: row.filename });
        }
      }

      // Apply deletes first so rows moving across collections free their unique uid/entity keys.
      for (const target of toDelete) {
        tx.delete(calendarResources)
          .where(
            and(
              eq(calendarResources.generation, liveGeneration),
              eq(calendarResources.collection, target.collection),
              eq(calendarResources.filename, target.filename),
            ),
          )
          .run();
      }

      for (const resource of toUpdate) {
        const row = resourceRow(liveGeneration, resource);
        tx.update(calendarResources)
          .set({
            ownerUserId: row.ownerUserId,
            body: row.body,
            byteLength: row.byteLength,
            etag: row.etag,
            start: row.start,
            end: row.end,
            projection: row.projection,
          })
          .where(
            and(
              eq(calendarResources.generation, liveGeneration),
              eq(calendarResources.collection, resource.collection),
              eq(calendarResources.filename, resource.filename),
            ),
          )
          .run();
      }

      for (const resource of toInsert) {
        tx.insert(calendarResources)
          .values(resourceRow(liveGeneration, resource))
          .run();
        tx.insert(calendarIdentities)
          .values({
            scope: CALDAV_COLLECTION_SPEC[resource.collection].scope,
            shortcode: resource.projection.id,
            entity: resource.projection.entity,
            filename: resource.filename,
            uid: resource.uid,
          })
          .onConflictDoNothing({
            target: [calendarIdentities.scope, calendarIdentities.shortcode],
          })
          .run();
      }

      const existingDocs = new Map(
        tx
          .select()
          .from(calendarDocuments)
          .all()
          .map((doc) => [doc.feed, doc]),
      );
      let documentsChanged = false;
      for (const [feed, document] of Object.entries(documents)) {
        const existing = existingDocs.get(feed);
        const changed =
          !existing ||
          existing.itemCount !== document.itemCount ||
          (existing.etag !== document.etag &&
            stripDtstamp(existing.body) !== stripDtstamp(document.body));
        if (!changed) continue;
        documentsChanged = true;
        const value = {
          feed,
          ...document,
          revision: existing ? existing.revision + 1 : liveGeneration,
        };
        tx.insert(calendarDocuments)
          .values(value)
          .onConflictDoUpdate({ target: calendarDocuments.feed, set: value })
          .run();
      }

      const resourcesChanged =
        toDelete.length > 0 || toUpdate.length > 0 || toInsert.length > 0;
      if (isFirstPublish || resourcesChanged) {
        tx.update(calendarMeta)
          .set({
            generation: liveGeneration,
            generatedAt: documents.all.generatedAt,
            origin,
            refreshFailedAt: null,
            changeSeq: sql`${calendarMeta.changeSeq} + 1`,
          })
          .where(eq(calendarMeta.id, 1))
          .run();
      } else if (
        documentsChanged ||
        meta.refreshFailedAt !== null ||
        meta.origin !== origin
      ) {
        tx.update(calendarMeta)
          .set({
            ...(documentsChanged
              ? { generatedAt: documents.all.generatedAt }
              : {}),
            origin,
            refreshFailedAt: null,
          })
          .where(eq(calendarMeta.id, 1))
          .run();
      }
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

  /** Covering-index metadata projection for PROPFIND Depth: 1 (no body or projection JSON). */
  listMetadata(
    collection: CalDavCollection,
    actorId: UserId,
  ): CalDavResourceMetadata[] {
    return this.db
      .select({
        filename: calendarResources.filename,
        etag: calendarResources.etag,
        byteLength: calendarResources.byteLength,
      })
      .from(calendarResources)
      .where(this.visible(collection, actorId))
      .orderBy(calendarResources.filename)
      .all();
  }

  getMetadata(
    collection: CalDavCollection,
    filename: string,
    actorId: UserId,
  ): CalDavResourceMetadata | null {
    return (
      this.db
        .select({
          filename: calendarResources.filename,
          etag: calendarResources.etag,
          byteLength: calendarResources.byteLength,
        })
        .from(calendarResources)
        .where(
          and(
            this.visible(collection, actorId),
            eq(calendarResources.filename, filename),
          ),
        )
        .get() ?? null
    );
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

function resourceKey(collection: CalDavCollection, filename: string): string {
  return `${collection}\0${filename}`;
}

function stripDtstamp(body: string): string {
  return body.replace(/^DTSTAMP:[^\r\n]*\r?\n?/gm, "");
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
    byteLength: textEncoder.encode(resource.body).byteLength,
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
