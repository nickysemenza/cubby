import type {
  LedgerPartyId,
  LedgerPartyShortcode,
  UserId,
} from "@cubby/schemas/identifiers";
import {
  CATALOG_NOTES_PREVIEW_MAX_CHARS,
  CATALOG_SYNC_ENTITY_KINDS,
  CATALOG_SYNC_SCHEMA_VERSION,
  catalogSyncEntitySchema,
  type CatalogDeltaItem,
  type CatalogDeltaOutput,
  type CatalogSyncEntity,
} from "@cubby/schemas/sync";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { sqlEnumList } from "~/server/db/sql-enum";
import { memberVisibleEntitySql } from "~/server/entity-kernel/repo/member-visible-entity";

const CURSOR_VERSION = "v1";
const UNSIGNED_INT_PATTERN = /^\d+$/u;
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/u;
const CURSOR_TOKEN_PATTERN = /^[A-Za-z0-9_-]+$/u;
const NOTES_SQL_PREFIX_CHARS = 1024;
const FALLBACK_EPOCH_ID = "00000000-0000-0000-0000-000000000000";

/** Maximum signed 64-bit integer accepted by PostgreSQL `bigint`. */
const MAX_PG_BIGINT = 9223372036854775807n;
/** Maximum unsigned 64-bit integer accepted by PostgreSQL `xid8`. */
const MAX_PG_XID8 = 18446744073709551615n;

const DEFAULT_BACKFILL_BATCH_SIZE = 500;
const BOOTSTRAP_MAX_BACKFILL_BATCHES = 2;
const INCREMENTAL_MAX_BACKFILL_BATCHES = 1;

const catalogSyncEntitySqlList = sqlEnumList(
  catalogSyncEntitySchema,
  CATALOG_SYNC_ENTITY_KINDS,
);

export type CatalogDeltaCursor =
  | {
      readonly mode: "incremental";
      readonly schemaVersion: number;
      readonly memberKey: string;
      readonly envFingerprint: string;
      readonly xid: bigint;
      readonly revision: bigint;
      /**
       * Retention watermark (`CatalogDeltaState.minRetainedRevision`) already
       * satisfied when this cursor was issued. Kept separate from `revision`
       * so multi-page incremental pagination under elevated retention never
       * distorts the tuple tiebreaker `(catalogXid, catalogRevision)` or
       * falsely rejects valid pages.
       */
      readonly retainedRevision: bigint;
    }
  | {
      readonly mode: "bootstrap";
      readonly schemaVersion: number;
      readonly memberKey: string;
      readonly envFingerprint: string;
      readonly ceilingXid: bigint;
      /**
       * `CatalogDeltaState.minRetainedRevision` captured when bootstrap started.
       * Checked instead of the paginated row's `revision`, which can legitimately
       * be lower than `minRetainedRevision` on early bootstrap pages.
       */
      readonly bootstrapMinRetainedRevision: bigint;
      readonly xid: bigint;
      readonly revision: bigint;
    };

function parseBigIntInRange(raw: string, max: bigint): bigint | null {
  if (!UNSIGNED_INT_PATTERN.test(raw) || raw.length > 20) return null;
  const value = BigInt(raw);
  return value <= max ? value : null;
}

function maxBigInt(a: bigint, b: bigint): bigint {
  return a >= b ? a : b;
}

/**
 * Stable cursor-safe member binding key: prefers the member's ledger-party
 * shortcode (`LPY-...`) and falls back to the authenticated user id if the
 * login has not yet claimed a household member party.
 */
export function formatCatalogMemberKey(identity: {
  memberShortcode: LedgerPartyShortcode | string | null;
  userId: UserId | string;
}): string {
  const raw = identity.memberShortcode?.trim()
    ? identity.memberShortcode.trim()
    : `usr_${identity.userId}`;
  return raw.replace(/[^A-Za-z0-9_-]/gu, "_");
}

/**
 * Compute a compact, stable environment fingerprint from the deployment origin
 * and the database's `CatalogDeltaState.epochId`. Switching environments or
 * resetting the database invalidates stale client cursors cleanly.
 */
async function computeCatalogEnvFingerprint(
  appOrigin: string,
  epochId: string,
): Promise<string> {
  const payload = new TextEncoder().encode(
    `cubby-catalog-delta:${appOrigin}:${epochId}`,
  );
  const digest = await crypto.subtle.digest("SHA-256", payload);
  return Array.from(new Uint8Array(digest).subarray(0, 8), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** Encode a structured cursor string bound to schema, member, and environment. */
export function encodeCatalogDeltaCursor(cursor: CatalogDeltaCursor): string {
  const prefix = `${CURSOR_VERSION}:${cursor.schemaVersion}:${cursor.memberKey}:${cursor.envFingerprint}`;
  if (cursor.mode === "bootstrap") {
    return `${prefix}:b:${cursor.ceilingXid.toString()}:${cursor.bootstrapMinRetainedRevision.toString()}:${cursor.xid.toString()}:${cursor.revision.toString()}`;
  }
  return `${prefix}:i:${cursor.xid.toString()}:${cursor.revision.toString()}:${cursor.retainedRevision.toString()}`;
}

/** Parse a structured cursor string; returns null if malformed or out of SQL integer bounds. */
export function parseCatalogDeltaCursor(
  raw: string,
): CatalogDeltaCursor | null {
  const parts = raw.split(":");
  if (parts[0] !== CURSOR_VERSION) return null;
  const schemaVersionStr = parts[1];
  const memberKey = parts[2];
  const envFingerprint = parts[3];
  const mode = parts[4];
  if (
    !schemaVersionStr ||
    !POSITIVE_INT_PATTERN.test(schemaVersionStr) ||
    !memberKey ||
    !CURSOR_TOKEN_PATTERN.test(memberKey) ||
    !envFingerprint ||
    !CURSOR_TOKEN_PATTERN.test(envFingerprint)
  ) {
    return null;
  }
  const schemaVersion = Number(schemaVersionStr);
  if (!Number.isSafeInteger(schemaVersion) || schemaVersion <= 0) return null;

  if (mode === "i" && (parts.length === 7 || parts.length === 8)) {
    const xid = parseBigIntInRange(parts[5]!, MAX_PG_XID8);
    const revision = parseBigIntInRange(parts[6]!, MAX_PG_BIGINT);
    const retainedRevision =
      parts.length === 8 ? parseBigIntInRange(parts[7]!, MAX_PG_BIGINT) : 0n;
    if (xid === null || revision === null || retainedRevision === null) {
      return null;
    }
    return {
      mode: "incremental",
      schemaVersion,
      memberKey,
      envFingerprint,
      xid,
      revision,
      retainedRevision,
    };
  }

  if (mode === "b" && parts.length === 9) {
    const ceilingXid = parseBigIntInRange(parts[5]!, MAX_PG_XID8);
    const bootstrapMinRetainedRevision = parseBigIntInRange(
      parts[6]!,
      MAX_PG_BIGINT,
    );
    const xid = parseBigIntInRange(parts[7]!, MAX_PG_XID8);
    const revision = parseBigIntInRange(parts[8]!, MAX_PG_BIGINT);
    if (
      ceilingXid === null ||
      bootstrapMinRetainedRevision === null ||
      xid === null ||
      revision === null
    ) {
      return null;
    }
    return {
      mode: "bootstrap",
      schemaVersion,
      memberKey,
      envFingerprint,
      ceilingXid,
      bootstrapMinRetainedRevision,
      xid,
      revision,
    };
  }

  return null;
}

/** Build a compact, whitespace-normalized excerpt from SearchDocument body and imageText. */
function buildCatalogNotesPreview(
  bodyPrefix: string | null | undefined,
  imageTextPrefix: string | null | undefined,
): string {
  const parts: string[] = [];
  const cleanBody = (bodyPrefix ?? "").replace(/\s+/gu, " ").trim();
  if (cleanBody) parts.push(cleanBody);
  const cleanImage = (imageTextPrefix ?? "").replace(/\s+/gu, " ").trim();
  if (cleanImage) parts.push(cleanImage);
  if (parts.length === 0) return "";
  const joined = parts.join(" ");
  return joined.length <= CATALOG_NOTES_PREVIEW_MAX_CHARS
    ? joined
    : joined.slice(0, CATALOG_NOTES_PREVIEW_MAX_CHARS);
}

const rawCatalogRowSchema = z.object({
  entityKind: catalogSyncEntitySchema,
  entityId: z.string(),
  shortcode: z.string().nullable(),
  title: z.string(),
  subtitle: z.string().nullable(),
  typeHint: z.string().nullable(),
  aliases: z.array(z.string()),
  keywords: z.array(z.string()),
  bodyPrefix: z.string(),
  imageTextPrefix: z.string(),
  emoji: z.string().nullable(),
  coverImageKey: z.string().nullable(),
  facts: z.array(z.string()),
  catalogXid: z.string(),
  catalogRevision: z.string(),
  isLiveVisible: z.boolean(),
});

const rawDeltaResponseSchema = z.object({
  snapshotXmin: z.string(),
  minRetainedRevision: z.string(),
  epochId: z.string(),
  sequenceLastValue: z.string(),
  watermarkXid: z.string().nullable(),
  watermarkRevision: z.string().nullable(),
  hasPendingCommits: z.boolean(),
  hasUninitialized: z.boolean(),
  items: z.array(rawCatalogRowSchema),
});

const rawWatermarkOnlySchema = z.object({
  watermarkRevision: z.string().nullable(),
});

const rawBackfillResultSchema = z.object({
  stampedCount: z.number().int().nonnegative(),
});

type CursorPosition = {
  readonly xid: bigint;
  readonly revision: bigint;
};

function maxPosition(a: CursorPosition, b: CursorPosition): CursorPosition {
  if (b.xid > a.xid) return b;
  if (b.xid < a.xid) return a;
  return b.revision >= a.revision ? b : a;
}

function resetResponse(serverRevision: string): CatalogDeltaOutput {
  return {
    resetRequired: true,
    schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
    serverRevision,
    items: [],
    hasMore: false,
    hasPendingCommits: false,
    nextCursor: null,
  };
}

/**
 * Lazily stamp `catalogRevision` and `catalogXid` onto a bounded batch of
 * pre-migration `SearchDocument` rows without blocking search reads or writes.
 *
 * Uses `SearchDocument_catalog_uninitialized_idx` with `FOR UPDATE SKIP LOCKED`
 * so concurrent writes are never stalled; setting `catalogRevision = NULL`
 * delegates sequence + xid stamping to `SearchDocument_stamp_catalog_revision_trigger`.
 */
export async function backfillPendingCatalogRevisions(
  db: Database | DrizzleTransaction,
  batchSize = DEFAULT_BACKFILL_BATCH_SIZE,
): Promise<number> {
  const boundedBatchSize = Math.min(Math.max(Math.trunc(batchSize), 1), 1000);
  const result = await unwrapDb(db).execute(
    sql`
      WITH batch AS (
        SELECT id
        FROM "SearchDocument"
        WHERE ("catalogRevision" IS NULL OR "catalogXid" IS NULL)
          AND "entityKind" IN (${catalogSyncEntitySqlList})
        ORDER BY "updatedAt" ASC, id ASC
        LIMIT ${boundedBatchSize}
        FOR UPDATE SKIP LOCKED
      ),
      stamped AS (
        UPDATE "SearchDocument" d
        SET "catalogRevision" = NULL,
            "catalogXid" = NULL
        FROM batch
        WHERE d.id = batch.id
        RETURNING d.id
      )
      SELECT count(*)::int AS "stampedCount"
      FROM stamped
    `,
    "objects",
  );
  return rawBackfillResultSchema.parse(result[0] ?? { stampedCount: 0 })
    .stampedCount;
}

async function readSafeServerRevision(
  db: Database | DrizzleTransaction,
): Promise<string> {
  const result = await unwrapDb(db).execute(
    sql`
      WITH snap AS MATERIALIZED (
        SELECT pg_snapshot_xmin(pg_current_snapshot()) AS xmin
      )
      SELECT (
        SELECT sd."catalogRevision"::text
        FROM "SearchDocument" sd, snap
        WHERE sd."catalogXid" IS NOT NULL
          AND sd."catalogRevision" IS NOT NULL
          AND sd."catalogXid" < snap.xmin
        ORDER BY sd."catalogXid" DESC, sd."catalogRevision" DESC
        LIMIT 1
      ) AS "watermarkRevision"
    `,
    "objects",
  );
  const parsed = rawWatermarkOnlySchema.parse(
    result[0] ?? { watermarkRevision: null },
  );
  return parsed.watermarkRevision ?? "0";
}

function isCursorValidForSnapshot(
  cursor: CatalogDeltaCursor,
  snapshot: {
    readonly envFingerprint: string;
    readonly snapshotXmin: bigint;
    readonly minRetainedRevision: bigint;
    readonly maxSequenceRevision: bigint;
  },
): boolean {
  if (cursor.envFingerprint !== snapshot.envFingerprint) return false;
  // Every legitimately issued cursor came from rows with catalogXid < xmin
  // (or 0n on an empty table), and xmin is monotonically non-decreasing.
  if (cursor.xid >= snapshot.snapshotXmin) return false;

  if (cursor.mode === "bootstrap") {
    if (cursor.ceilingXid > snapshot.snapshotXmin) return false;
    if (cursor.bootstrapMinRetainedRevision !== snapshot.minRetainedRevision) {
      return false;
    }
    if (cursor.revision > snapshot.maxSequenceRevision) return false;
    return true;
  }

  const effectiveRetainedRevision = maxBigInt(
    cursor.revision,
    cursor.retainedRevision,
  );
  if (effectiveRetainedRevision < snapshot.minRetainedRevision) return false;
  if (cursor.revision > snapshot.maxSequenceRevision) return false;
  return true;
}

export interface ReadCatalogDeltaOptions {
  readonly cursor?: string | null;
  readonly schemaVersion?: number;
  readonly limit?: number;
  readonly member: LedgerPartyId | null;
  readonly memberKey: string;
  readonly appOrigin: string;
  /** Optional explicit override for deterministic testing of environment mismatches. */
  readonly envFingerprintOverride?: string;
}

/**
 * Commit-order-safe paginated catalog replication read over `"SearchDocument"`.
 *
 * Uses one single-statement CTE query so `pg_snapshot_xmin(pg_current_snapshot())`,
 * retention watermark (`CatalogDeltaState`), sequence ceiling, safe high-water mark,
 * deferred-commit indicator, and page rows share a single MVCC snapshot. Ordering
 * by `(catalogXid, catalogRevision)` with `catalogXid < xmin` prevents skipping an
 * earlier uncommitted transaction even when concurrent transactions allocate sequence
 * numbers out of xid order.
 */
export async function readCatalogDelta(
  db: Database | DrizzleTransaction,
  options: ReadCatalogDeltaOptions,
): Promise<CatalogDeltaOutput> {
  const limit = Math.min(Math.max(options.limit ?? 500, 1), 1000);

  if (
    options.schemaVersion !== undefined &&
    options.schemaVersion !== CATALOG_SYNC_SCHEMA_VERSION
  ) {
    return resetResponse(await readSafeServerRevision(db));
  }

  let parsedCursor: CatalogDeltaCursor | null = null;
  if (options.cursor !== null && options.cursor !== undefined) {
    parsedCursor = parseCatalogDeltaCursor(options.cursor);
    if (
      !parsedCursor ||
      parsedCursor.schemaVersion !== CATALOG_SYNC_SCHEMA_VERSION ||
      parsedCursor.memberKey !== options.memberKey
    ) {
      return resetResponse(await readSafeServerRevision(db));
    }
  }

  const liveVisibleSql: SQL = sql`(
    ${notDeleted("sd")}
    AND e.id IS NOT NULL
    AND ${notDeleted("e")}
    AND e."mergedIntoId" IS NULL
    AND e.shortcode IS NOT NULL
    AND ${memberVisibleEntitySql(options.member)}
  )`;

  const cursorFilterSql: SQL =
    parsedCursor === null
      ? sql`AND ${liveVisibleSql}`
      : parsedCursor.mode === "bootstrap"
        ? sql`
            AND ${parsedCursor.bootstrapMinRetainedRevision.toString()}::bigint = retention."minRetainedRevision"
            AND (sd."catalogXid", sd."catalogRevision") > (${parsedCursor.xid.toString()}::xid8, ${parsedCursor.revision.toString()}::bigint)
            AND (${liveVisibleSql} OR sd."catalogXid" >= ${parsedCursor.ceilingXid.toString()}::xid8)
          `
        : sql`
            AND ${maxBigInt(parsedCursor.revision, parsedCursor.retainedRevision).toString()}::bigint >= retention."minRetainedRevision"
            AND (sd."catalogXid", sd."catalogRevision") > (${parsedCursor.xid.toString()}::xid8, ${parsedCursor.revision.toString()}::bigint)
          `;

  const executeDeltaQuery = async () => {
    const result = await unwrapDb(db).execute(
      sql`
        WITH snap AS MATERIALIZED (
          SELECT pg_snapshot_xmin(pg_current_snapshot()) AS xmin
        ),
        retention AS MATERIALIZED (
          SELECT
            COALESCE(MAX("minRetainedRevision"), 0)::bigint AS "minRetainedRevision",
            COALESCE(MAX("epochId"::text), ${FALLBACK_EPOCH_ID}) AS "epochId"
          FROM "CatalogDeltaState"
        ),
        seq AS MATERIALIZED (
          SELECT COALESCE(
            (
              SELECT last_value
              FROM pg_sequences
              WHERE schemaname = 'public'
                AND sequencename = 'SearchDocument_catalogRevision_seq'
            ),
            0
          )::bigint AS "lastValue"
        ),
        watermark AS MATERIALIZED (
          SELECT
            sd."catalogXid"::text AS "catalogXid",
            sd."catalogRevision"::text AS "catalogRevision"
          FROM "SearchDocument" sd, snap
          WHERE sd."catalogXid" IS NOT NULL
            AND sd."catalogRevision" IS NOT NULL
            AND sd."catalogXid" < snap.xmin
          ORDER BY sd."catalogXid" DESC, sd."catalogRevision" DESC
          LIMIT 1
        ),
        page AS (
          SELECT
            sd."entityKind" AS "entityKind",
            sd."entityId"::text AS "entityId",
            CASE WHEN ${liveVisibleSql} THEN e.shortcode ELSE NULL END AS shortcode,
            CASE WHEN ${liveVisibleSql} THEN sd.title ELSE '' END AS title,
            CASE WHEN ${liveVisibleSql} THEN sd.subtitle ELSE NULL END AS subtitle,
            CASE WHEN ${liveVisibleSql} THEN sd."typeHint" ELSE NULL END AS "typeHint",
            CASE WHEN ${liveVisibleSql} THEN sd.aliases ELSE ARRAY[]::text[] END AS aliases,
            CASE WHEN ${liveVisibleSql} THEN sd.keywords ELSE ARRAY[]::text[] END AS keywords,
            CASE WHEN ${liveVisibleSql} THEN left(sd.body, ${NOTES_SQL_PREFIX_CHARS}) ELSE '' END AS "bodyPrefix",
            CASE WHEN ${liveVisibleSql} THEN left(sd."imageText", ${NOTES_SQL_PREFIX_CHARS}) ELSE '' END AS "imageTextPrefix",
            CASE WHEN ${liveVisibleSql} THEN sd.emoji ELSE NULL END AS emoji,
            CASE WHEN ${liveVisibleSql} THEN sd."coverImageKey" ELSE NULL END AS "coverImageKey",
            CASE WHEN ${liveVisibleSql} THEN sd.facts ELSE ARRAY[]::text[] END AS facts,
            sd."catalogXid"::text AS "catalogXid",
            sd."catalogRevision"::text AS "catalogRevision",
            ${liveVisibleSql} AS "isLiveVisible",
            sd."catalogXid" AS "_sortXid",
            sd."catalogRevision" AS "_sortRev"
          FROM "SearchDocument" sd
          LEFT JOIN "Entity" e
            ON e.id = sd."entityId"
            AND e.kind = sd."entityKind"
          CROSS JOIN snap
          CROSS JOIN retention
          WHERE sd."entityKind" = ANY(${textArrayParam(CATALOG_SYNC_ENTITY_KINDS)})
            AND sd."catalogXid" IS NOT NULL
            AND sd."catalogRevision" IS NOT NULL
            AND sd."catalogXid" < snap.xmin
            ${cursorFilterSql}
          ORDER BY sd."catalogXid" ASC, sd."catalogRevision" ASC
          LIMIT ${limit + 1}
        )
        SELECT
          snap.xmin::text AS "snapshotXmin",
          retention."minRetainedRevision"::text AS "minRetainedRevision",
          retention."epochId" AS "epochId",
          seq."lastValue"::text AS "sequenceLastValue",
          watermark."catalogXid" AS "watermarkXid",
          watermark."catalogRevision" AS "watermarkRevision",
          -- includes-deleted: committed soft-delete tombstones at catalogXid >= xmin must trigger a retry
          EXISTS (
            SELECT 1
            FROM "SearchDocument" d
            WHERE d."entityKind" = ANY(${textArrayParam(CATALOG_SYNC_ENTITY_KINDS)})
              AND d."catalogXid" IS NOT NULL
              AND d."catalogRevision" IS NOT NULL
              AND d."catalogXid" >= snap.xmin
          ) AS "hasPendingCommits",
          -- includes-deleted: uninitialized index covers all catalog rows so backfill drains to 0 bytes
          EXISTS (
            SELECT 1
            FROM "SearchDocument" d
            WHERE (d."catalogRevision" IS NULL OR d."catalogXid" IS NULL)
              AND d."entityKind" IN (${catalogSyncEntitySqlList})
          ) AS "hasUninitialized",
          COALESCE(
            (
              SELECT jsonb_agg(
                jsonb_build_object(
                  'entityKind', p."entityKind",
                  'entityId', p."entityId",
                  'shortcode', p.shortcode,
                  'title', p.title,
                  'subtitle', p.subtitle,
                  'typeHint', p."typeHint",
                  'aliases', p.aliases,
                  'keywords', p.keywords,
                  'bodyPrefix', p."bodyPrefix",
                  'imageTextPrefix', p."imageTextPrefix",
                  'emoji', p.emoji,
                  'coverImageKey', p."coverImageKey",
                  'facts', p.facts,
                  'catalogXid', p."catalogXid",
                  'catalogRevision', p."catalogRevision",
                  'isLiveVisible', p."isLiveVisible"
                )
                ORDER BY p."_sortXid" ASC, p."_sortRev" ASC
              )
              FROM page p
            ),
            '[]'::jsonb
          ) AS items
        FROM snap
        CROSS JOIN retention
        CROSS JOIN seq
        LEFT JOIN watermark ON true
      `,
      "objects",
    );
    return rawDeltaResponseSchema.parse(result[0]);
  };

  let row = await executeDeltaQuery();

  const unpackSnapshot = async (
    raw: z.infer<typeof rawDeltaResponseSchema>,
  ) => {
    const minRetainedRevision = BigInt(raw.minRetainedRevision);
    const snapshotXmin = BigInt(raw.snapshotXmin);
    const watermarkPos: CursorPosition =
      raw.watermarkXid !== null && raw.watermarkRevision !== null
        ? {
            xid: BigInt(raw.watermarkXid),
            revision: BigInt(raw.watermarkRevision),
          }
        : { xid: 0n, revision: 0n };
    const maxSequenceRevision = maxBigInt(
      BigInt(raw.sequenceLastValue),
      watermarkPos.revision,
    );
    const envFingerprint =
      options.envFingerprintOverride ??
      (await computeCatalogEnvFingerprint(options.appOrigin, raw.epochId));
    return {
      minRetainedRevision,
      snapshotXmin,
      watermarkPos,
      serverRevision: watermarkPos.revision.toString(),
      maxSequenceRevision,
      envFingerprint,
    };
  };

  let snapshot = await unpackSnapshot(row);

  if (
    parsedCursor !== null &&
    !isCursorValidForSnapshot(parsedCursor, snapshot)
  ) {
    return resetResponse(snapshot.serverRevision);
  }

  // Lazily backfill any pre-migration rows without blocking searches or DDL.
  // Steady state skips this branch completely (zero extra round-trips).
  if (row.hasUninitialized) {
    const maxBatches =
      parsedCursor === null
        ? BOOTSTRAP_MAX_BACKFILL_BATCHES
        : INCREMENTAL_MAX_BACKFILL_BATCHES;
    let totalStamped = 0;
    for (let batch = 0; batch < maxBatches; batch += 1) {
      const stamped = await backfillPendingCatalogRevisions(
        db,
        DEFAULT_BACKFILL_BATCH_SIZE,
      );
      totalStamped += stamped;
      if (stamped < DEFAULT_BACKFILL_BATCH_SIZE) break;
    }
    if (totalStamped > 0) {
      row = await executeDeltaQuery();
      snapshot = await unpackSnapshot(row);
      if (
        parsedCursor !== null &&
        !isCursorValidForSnapshot(parsedCursor, snapshot)
      ) {
        return resetResponse(snapshot.serverRevision);
      }
    }
  }

  const hasMore = row.items.length > limit;
  const pageRows = hasMore ? row.items.slice(0, limit) : row.items;

  const items: CatalogDeltaItem[] = pageRows.map((entry) => {
    const entityKind: CatalogSyncEntity = entry.entityKind;
    if (entry.isLiveVisible && entry.shortcode !== null) {
      return {
        op: "upsert",
        entityKind,
        entityId: entry.entityId,
        id: entry.shortcode,
        title: entry.title,
        subtitle: entry.subtitle,
        typeHint: entry.typeHint,
        aliases: entry.aliases,
        keywords: entry.keywords,
        notesPreview: buildCatalogNotesPreview(
          entry.bodyPrefix,
          entry.imageTextPrefix,
        ),
        emoji: entry.emoji,
        coverImageKey: entry.coverImageKey,
        facts: entry.facts,
        revision: entry.catalogRevision,
      };
    }
    return {
      op: "delete",
      entityKind,
      entityId: entry.entityId,
      revision: entry.catalogRevision,
    };
  });

  let nextCursor: string;
  if (hasMore) {
    const last = pageRows[pageRows.length - 1]!;
    const lastXid = BigInt(last.catalogXid);
    const lastRev = BigInt(last.catalogRevision);
    if (parsedCursor === null || parsedCursor.mode === "bootstrap") {
      const ceilingXid =
        parsedCursor?.mode === "bootstrap"
          ? parsedCursor.ceilingXid
          : snapshot.snapshotXmin;
      const bootstrapMinRetainedRevision =
        parsedCursor?.mode === "bootstrap"
          ? parsedCursor.bootstrapMinRetainedRevision
          : snapshot.minRetainedRevision;
      nextCursor = encodeCatalogDeltaCursor({
        mode: "bootstrap",
        schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
        memberKey: options.memberKey,
        envFingerprint: snapshot.envFingerprint,
        ceilingXid,
        bootstrapMinRetainedRevision,
        xid: lastXid,
        revision: lastRev,
      });
    } else {
      const retainedRevision =
        parsedCursor?.mode === "incremental"
          ? maxBigInt(
              parsedCursor.retainedRevision,
              snapshot.minRetainedRevision,
            )
          : snapshot.minRetainedRevision;
      nextCursor = encodeCatalogDeltaCursor({
        mode: "incremental",
        schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
        memberKey: options.memberKey,
        envFingerprint: snapshot.envFingerprint,
        xid: lastXid,
        revision: lastRev,
        retainedRevision,
      });
    }
  } else {
    let endPos: CursorPosition =
      parsedCursor !== null
        ? { xid: parsedCursor.xid, revision: parsedCursor.revision }
        : { xid: 0n, revision: 0n };
    if (pageRows.length > 0) {
      const last = pageRows[pageRows.length - 1]!;
      endPos = maxPosition(endPos, {
        xid: BigInt(last.catalogXid),
        revision: BigInt(last.catalogRevision),
      });
    }
    endPos = maxPosition(endPos, snapshot.watermarkPos);
    const retainedRevision =
      parsedCursor?.mode === "incremental"
        ? maxBigInt(parsedCursor.retainedRevision, snapshot.minRetainedRevision)
        : snapshot.minRetainedRevision;
    nextCursor = encodeCatalogDeltaCursor({
      mode: "incremental",
      schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
      memberKey: options.memberKey,
      envFingerprint: snapshot.envFingerprint,
      xid: endPos.xid,
      revision: endPos.revision,
      retainedRevision,
    });
  }

  return {
    resetRequired: false,
    schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
    serverRevision: snapshot.serverRevision,
    items,
    hasMore,
    hasPendingCommits: row.hasPendingCommits || row.hasUninitialized,
    nextCursor,
  };
}
