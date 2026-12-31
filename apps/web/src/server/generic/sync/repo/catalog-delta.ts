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
import { memberVisibleEntitySql } from "~/server/entity-kernel/repo/member-visible-entity";

const CURSOR_VERSION = "v1";
const UNSIGNED_INT_PATTERN = /^\d+$/u;
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/u;
const CURSOR_TOKEN_PATTERN = /^[A-Za-z0-9_-]+$/u;
const NOTES_SQL_PREFIX_CHARS = 1024;
const FALLBACK_EPOCH_ID = "00000000-0000-0000-0000-000000000000";

export type CatalogDeltaCursor =
  | {
      readonly mode: "incremental";
      readonly schemaVersion: number;
      readonly memberKey: string;
      readonly envFingerprint: string;
      readonly xid: bigint;
      readonly revision: bigint;
    }
  | {
      readonly mode: "bootstrap";
      readonly schemaVersion: number;
      readonly memberKey: string;
      readonly envFingerprint: string;
      readonly ceilingXid: bigint;
      readonly xid: bigint;
      readonly revision: bigint;
    };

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
    return `${prefix}:b:${cursor.ceilingXid.toString()}:${cursor.xid.toString()}:${cursor.revision.toString()}`;
  }
  return `${prefix}:i:${cursor.xid.toString()}:${cursor.revision.toString()}`;
}

/** Parse a structured cursor string; returns null if malformed. */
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

  if (mode === "i" && parts.length === 7) {
    const xidStr = parts[5]!;
    const revStr = parts[6]!;
    if (
      !UNSIGNED_INT_PATTERN.test(xidStr) ||
      !UNSIGNED_INT_PATTERN.test(revStr)
    )
      return null;
    return {
      mode: "incremental",
      schemaVersion,
      memberKey,
      envFingerprint,
      xid: BigInt(xidStr),
      revision: BigInt(revStr),
    };
  }

  if (mode === "b" && parts.length === 8) {
    const ceilingStr = parts[5]!;
    const xidStr = parts[6]!;
    const revStr = parts[7]!;
    if (
      !UNSIGNED_INT_PATTERN.test(ceilingStr) ||
      !UNSIGNED_INT_PATTERN.test(xidStr) ||
      !UNSIGNED_INT_PATTERN.test(revStr)
    ) {
      return null;
    }
    return {
      mode: "bootstrap",
      schemaVersion,
      memberKey,
      envFingerprint,
      ceilingXid: BigInt(ceilingStr),
      xid: BigInt(xidStr),
      revision: BigInt(revStr),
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
  watermarkXid: z.string().nullable(),
  watermarkRevision: z.string().nullable(),
  items: z.array(rawCatalogRowSchema),
});

const rawWatermarkOnlySchema = z.object({
  watermarkRevision: z.string().nullable(),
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
 * retention watermark (`CatalogDeltaState`), safe high-water mark, and page rows
 * share a single MVCC snapshot. Ordering by `(catalogXid, catalogRevision)` with
 * `catalogXid < xmin` prevents skipping an earlier uncommitted transaction even
 * when concurrent transactions allocate sequence numbers out of xid order.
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
            AND ${parsedCursor.revision.toString()}::bigint >= retention."minRetainedRevision"
            AND (sd."catalogXid", sd."catalogRevision") > (${parsedCursor.xid.toString()}::xid8, ${parsedCursor.revision.toString()}::bigint)
            AND (${liveVisibleSql} OR sd."catalogXid" >= ${parsedCursor.ceilingXid.toString()}::xid8)
          `
        : sql`
            AND ${parsedCursor.revision.toString()}::bigint >= retention."minRetainedRevision"
            AND (sd."catalogXid", sd."catalogRevision") > (${parsedCursor.xid.toString()}::xid8, ${parsedCursor.revision.toString()}::bigint)
          `;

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
        watermark."catalogXid" AS "watermarkXid",
        watermark."catalogRevision" AS "watermarkRevision",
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
      LEFT JOIN watermark ON true
    `,
    "objects",
  );

  const row = rawDeltaResponseSchema.parse(result[0]);
  const minRetainedRevision = BigInt(row.minRetainedRevision);
  const watermarkPos: CursorPosition =
    row.watermarkXid !== null && row.watermarkRevision !== null
      ? {
          xid: BigInt(row.watermarkXid),
          revision: BigInt(row.watermarkRevision),
        }
      : { xid: 0n, revision: 0n };
  const serverRevision = watermarkPos.revision.toString();

  const envFingerprint =
    options.envFingerprintOverride ??
    (await computeCatalogEnvFingerprint(options.appOrigin, row.epochId));

  if (
    parsedCursor !== null &&
    (parsedCursor.envFingerprint !== envFingerprint ||
      parsedCursor.revision < minRetainedRevision)
  ) {
    return resetResponse(serverRevision);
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
          : BigInt(row.snapshotXmin);
      nextCursor = encodeCatalogDeltaCursor({
        mode: "bootstrap",
        schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
        memberKey: options.memberKey,
        envFingerprint,
        ceilingXid,
        xid: lastXid,
        revision: lastRev,
      });
    } else {
      nextCursor = encodeCatalogDeltaCursor({
        mode: "incremental",
        schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
        memberKey: options.memberKey,
        envFingerprint,
        xid: lastXid,
        revision: lastRev,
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
    endPos = maxPosition(endPos, watermarkPos);
    // Keep end-of-stream cursor >= minRetainedRevision even on an empty table
    // so the subsequent incremental poll never enters a reset loop.
    if (endPos.revision < minRetainedRevision) {
      endPos = { xid: endPos.xid, revision: minRetainedRevision };
    }
    nextCursor = encodeCatalogDeltaCursor({
      mode: "incremental",
      schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
      memberKey: options.memberKey,
      envFingerprint,
      xid: endPos.xid,
      revision: endPos.revision,
    });
  }

  return {
    resetRequired: false,
    schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
    serverRevision,
    items,
    hasMore,
    hasPendingCommits: false,
    nextCursor,
  };
}
