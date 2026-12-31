import type {
  R2Bucket,
  R2HTTPMetadata,
  R2ListOptions,
  R2Object,
  R2ObjectBody,
  R2PutOptions,
} from "@cloudflare/workers-types";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  sql,
} from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import {
  advisoryXactLock,
  tryAdvisoryXactLock,
} from "~/server/db/advisory-lock";
import { arrayElement } from "~/server/db/helpers/array-param";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import {
  CURRENT_HEALTH_ROLLUP_VERSION,
  healthArchiveDeletion,
  healthArchiveSegment,
  healthCoverage,
  healthOrigin,
  healthReading,
  healthReadingPart,
  healthReadingTombstone,
  healthStream,
  type HealthArchiveSegmentRow,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { createLogger } from "~/server/observability/log";

import { originHash, type Origin } from "./detail-codec";

const log = createLogger("health-archive-r2");

const MONTH_KEY_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const PRUNE_CHUNK_SIZE = 5_000;
const RESTORE_CHUNK_SIZE = 2_000;
const R2_DELETE_BATCH_SIZE = 1_000;
const TOMBSTONE_SYNC_BATCH_SIZE = 10_000;
const TOMBSTONE_SYNC_MAX_BATCHES_PER_PASS = 5;

/**
 * Closed UTC months strictly older than 60 days (`nextMonthStart <= now - 60d`)
 * are eligible for automatic R2 archival and verified hot-row pruning.
 */
export const HEALTH_HOT_RETENTION_DAYS = 60;

const archivedHealthSampleSchema = z.object({
  uuid: z.string().uuid(),
  start: z.string().datetime(),
  end: z.string().datetime(),
  value: z.number().nullable(),
  source: z.string(),
  unit: z.string().nullable(),
  envelope: z.string(),
  parts: z.number().int().nonnegative(),
  flags: z.number().int().nonnegative(),
  label: z.string().nullable(),
  extra: z.string().nullable(),
  partPayloads: z.array(z.string()).optional(),
});

export type ArchivedHealthSample = z.infer<typeof archivedHealthSampleSchema>;

interface EncodedHealthArchiveSegment {
  bytes: Uint8Array<ArrayBuffer>;
  byteSize: number;
  sha256: string;
  sampleCount: number;
}

export interface HealthArchiveSegmentVerification {
  ok: boolean;
  segmentId: string;
  objectKey: string;
  byteSize: number;
  sha256: string;
  sampleCount: number;
  errors: string[];
}

export interface ArchiveHealthStreamMonthResult {
  segment: HealthArchiveSegmentRow;
  verification: HealthArchiveSegmentVerification;
  prunedReadings: number;
  prunedParts: number;
}

export interface ArchivePendingHealthReadingsResult {
  archivedMonths: number;
  archivedSamples: number;
  prunedReadings: number;
  prunedParts: number;
  prunedTombstones: number;
  segments: HealthArchiveSegmentRow[];
  more: boolean;
}

export interface SyncHealthTombstonesResult {
  syncedCount: number;
  prunedCount: number;
}

export interface RestoreHealthSegmentResult {
  segmentId: string;
  verified: boolean;
  totalInSegment: number;
  restoredSamples: number;
  skippedTombstones: number;
  skippedExisting: number;
  skippedSuperseded: number;
  restoredParts: number;
}

export interface DrainPendingHealthArchiveDeletionsResult {
  deletedCount: number;
  failedCount: number;
  failedKeys: string[];
}

interface StoredMemoryR2Object {
  bytes: Uint8Array<ArrayBuffer>;
  httpMetadata?: R2HTTPMetadata;
  customMetadata?: Record<string, string>;
  etag: string;
  uploaded: Date;
}

/**
 * In-memory `R2Bucket` implementation for unit/integration tests that executes
 * real gzipped segment writes, reads, prefix listings, and batch deletes.
 */
export function createMemoryR2Bucket() {
  const store = new Map<string, StoredMemoryR2Object>();

  const toCopy = (raw: Uint8Array): Uint8Array<ArrayBuffer> => {
    const out = new Uint8Array(new ArrayBuffer(raw.byteLength));
    out.set(raw);
    return out;
  };

  const objectMetaFields = (key: string, entry: StoredMemoryR2Object) => ({
    key,
    version: "1",
    size: entry.bytes.byteLength,
    etag: entry.etag,
    httpEtag: `"${entry.etag}"`,
    uploaded: entry.uploaded,
    httpMetadata: entry.httpMetadata,
    customMetadata: entry.customMetadata,
  });

  const toObjectMeta = (key: string, entry: StoredMemoryR2Object): R2Object =>
    fromPartial<R2Object>(objectMetaFields(key, entry));

  const bucket = fromPartial<R2Bucket>({
    async put(
      key: string,
      value:
        | ReadableStream
        | ArrayBuffer
        | ArrayBufferView
        | string
        | Blob
        | null,
      options?: R2PutOptions,
    ): Promise<R2Object> {
      let bytes: Uint8Array<ArrayBuffer>;
      if (value === null) {
        bytes = new Uint8Array(new ArrayBuffer(0));
      } else if (typeof value === "string") {
        bytes = toCopy(new TextEncoder().encode(value));
      } else if (value instanceof ArrayBuffer) {
        bytes = toCopy(new Uint8Array(value));
      } else if (ArrayBuffer.isView(value)) {
        bytes = toCopy(
          new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
        );
      } else if (value instanceof Blob) {
        bytes = toCopy(new Uint8Array(await value.arrayBuffer()));
      } else {
        bytes = toCopy(new Uint8Array(await new Response(value).arrayBuffer()));
      }
      const etag = `mem-${key}-${bytes.byteLength}-${store.size + 1}`;
      const httpMetadata: R2HTTPMetadata | undefined =
        options?.httpMetadata && !("get" in options.httpMetadata)
          ? options.httpMetadata
          : undefined;
      const entry: StoredMemoryR2Object = {
        bytes,
        httpMetadata,
        customMetadata: options?.customMetadata,
        etag,
        uploaded: new Date(),
      };
      store.set(key, entry);
      return toObjectMeta(key, entry);
    },

    async get(key: string): Promise<R2ObjectBody | null> {
      const entry = store.get(key);
      if (!entry) return null;
      const copy = toCopy(entry.bytes);
      return fromPartial<R2ObjectBody>({
        ...objectMetaFields(key, entry),
        body: new Response(copy).body as ReadableStream<Uint8Array>,
        bodyUsed: false,
        arrayBuffer: async () => toCopy(entry.bytes).buffer,
        bytes: async () => toCopy(entry.bytes),
        text: async () => new TextDecoder().decode(entry.bytes),
        json: async <T>() =>
          JSON.parse(new TextDecoder().decode(entry.bytes)) as T,
        blob: async () => new Blob([toCopy(entry.bytes)]),
      });
    },

    async head(key: string): Promise<R2Object | null> {
      const entry = store.get(key);
      return entry ? toObjectMeta(key, entry) : null;
    },

    async delete(keys: string | string[]): Promise<void> {
      if (Array.isArray(keys)) {
        for (const key of keys) store.delete(key);
      } else {
        store.delete(keys);
      }
    },

    async list(options?: R2ListOptions) {
      const prefix = options?.prefix ?? "";
      const limit = options?.limit ?? 1000;
      const allKeys = [...store.keys()]
        .filter((k) => k.startsWith(prefix))
        .sort();
      const startIndex = options?.cursor ? Number(options.cursor) : 0;
      const pageKeys = allKeys.slice(startIndex, startIndex + limit);
      const truncated = startIndex + limit < allKeys.length;
      return fromPartial<Awaited<ReturnType<R2Bucket["list"]>>>({
        objects: pageKeys.map((k) => toObjectMeta(k, store.get(k)!)),
        truncated,
        ...(truncated ? { cursor: String(startIndex + limit) } : {}),
        delimitedPrefixes: [],
      });
    },
  });

  return {
    bucket,
    store,
    keys: () => [...store.keys()].sort(),
  };
}

function healthArchiveObjectKey(
  memberId: LedgerPartyId,
  streamId: number,
  monthKey: string,
  segmentId: string,
): string {
  return `health/${memberId}/${streamId}/${monthKey}/${segmentId}.ndjson.gz`;
}

export function utcMonthKey(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

/**
 * Compute the UTC month-start cutoff for closed months strictly older than
 * `hotRetentionDays`. Matches SQL
 * `date_trunc('month', now() AT TIME ZONE 'UTC' - make_interval(days => hotRetentionDays))`.
 */
export function healthHotRetentionCutoff(
  hotRetentionDays: number = HEALTH_HOT_RETENTION_DAYS,
  now: Date = new Date(),
): Date {
  const shifted = new Date(now.getTime() - hotRetentionDays * 86_400_000);
  return new Date(
    Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), 1, 0, 0, 0, 0),
  );
}

export function monthKeyBounds(monthKey: string): {
  monthStart: Date;
  nextMonthStart: Date;
} {
  const match = MONTH_KEY_RE.exec(monthKey);
  if (!match) {
    throw createAppError(
      "HEALTH_UPLOAD_INVALID",
      `Invalid archive monthKey "${monthKey}"; expected YYYY-MM.`,
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  return {
    monthStart: new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0)),
    nextMonthStart: new Date(Date.UTC(year, month, 1, 0, 0, 0, 0)),
  };
}

function toArrayBufferCopy(
  input: Uint8Array | ArrayBuffer,
): Uint8Array<ArrayBuffer> {
  if (input instanceof ArrayBuffer) {
    const out = new Uint8Array(new ArrayBuffer(input.byteLength));
    out.set(new Uint8Array(input));
    return out;
  }
  const out = new Uint8Array(new ArrayBuffer(input.byteLength));
  out.set(input);
  return out;
}

async function transformBytes(
  input: Uint8Array<ArrayBuffer>,
  transform: TransformStream<Uint8Array, Uint8Array>,
): Promise<Uint8Array<ArrayBuffer>> {
  const writer = transform.writable.getWriter();
  const writePromise = writer.write(input).then(() => writer.close());
  const readPromise = new Response(transform.readable).arrayBuffer();
  const [, buffer] = await Promise.all([writePromise, readPromise]);
  return new Uint8Array(buffer);
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

function compareSamplesDesc(
  a: Pick<ArchivedHealthSample, "start" | "uuid">,
  b: Pick<ArchivedHealthSample, "start" | "uuid">,
): number {
  if (a.start !== b.start) return a.start > b.start ? -1 : 1;
  if (a.uuid !== b.uuid) return a.uuid > b.uuid ? -1 : 1;
  return 0;
}

/**
 * Encode normalized health samples into an immutable gzipped NDJSON segment
 * using Web Standard `CompressionStream("gzip")` + `crypto.subtle.digest`.
 */
async function encodeHealthArchiveSegment(
  records: readonly ArchivedHealthSample[],
): Promise<EncodedHealthArchiveSegment> {
  const sorted = [...records].sort(compareSamplesDesc);
  const ndjson =
    sorted.length === 0
      ? ""
      : `${sorted.map((record) => JSON.stringify(record)).join("\n")}\n`;
  const rawBytes = toArrayBufferCopy(new TextEncoder().encode(ndjson));
  const gzipped = await transformBytes(
    rawBytes,
    new CompressionStream("gzip") as unknown as TransformStream<
      Uint8Array,
      Uint8Array
    >,
  );
  const sha256 = await sha256Hex(gzipped);
  return {
    bytes: gzipped,
    byteSize: gzipped.byteLength,
    sha256,
    sampleCount: sorted.length,
  };
}

/**
 * Decode and schema-validate a gzipped NDJSON segment using Web Standard
 * `DecompressionStream("gzip")`.
 */
async function decodeHealthArchiveSegment(
  bytes: Uint8Array | ArrayBuffer,
): Promise<ArchivedHealthSample[]> {
  const copy = toArrayBufferCopy(bytes);
  const decompressed = await transformBytes(
    copy,
    new DecompressionStream("gzip") as unknown as TransformStream<
      Uint8Array,
      Uint8Array
    >,
  );
  const text = new TextDecoder("utf-8", { fatal: true }).decode(decompressed);
  const records: ArchivedHealthSample[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    records.push(archivedHealthSampleSchema.parse(JSON.parse(line)));
  }
  return records;
}

export async function readArchiveSegmentRecords(
  bucket: R2Bucket,
  objectKey: string,
): Promise<ArchivedHealthSample[] | null> {
  const obj = await bucket.get(objectKey);
  if (!obj) return null;
  return decodeHealthArchiveSegment(await obj.arrayBuffer());
}

/**
 * Shared origin upsert helper used by both live upload and archive restoration.
 * Callers must hold the stream's `health-type` advisory lock.
 */
export async function ensureHealthOrigins(
  db: Database,
  streamId: number,
  origins: ReadonlyMap<string, Origin>,
): Promise<Map<string, number>> {
  if (origins.size === 0) return new Map();
  const client = getDb(db);
  const columns = { id: healthOrigin.id, hash: healthOrigin.hash };
  const hashes = [...origins.keys()];
  const known = await client
    .select(columns)
    .from(healthOrigin)
    .where(
      and(
        eq(healthOrigin.streamId, streamId),
        inArray(healthOrigin.hash, hashes),
      ),
    );
  const ids = new Map(known.map((row) => [row.hash, row.id]));
  const missing = [...origins].flatMap(([hash, value]) =>
    ids.has(hash) ? [] : [{ streamId, hash, ...value }],
  );
  if (missing.length > 0) {
    const inserted = await client
      .insert(healthOrigin)
      .values(missing)
      .returning(columns);
    for (const row of inserted) ids.set(row.hash, row.id);
  }
  return ids;
}

const orderedArrayLiteral = (
  values: readonly (string | number | Date | null | undefined)[],
) =>
  `{${values
    .map((v) =>
      v === null || v === undefined
        ? "NULL"
        : arrayElement(
            v instanceof Date ? v.toISOString().replace("Z", "") : String(v),
          ),
    )
    .join(",")}}`;

interface ExpectedSegmentManifest {
  segmentId: string;
  objectKey: string;
  byteSize: number;
  sha256: string;
  sampleCount: number;
  minStart: Date;
  maxStart: Date;
  minEnd: Date;
  maxEnd: Date;
  erasedAt?: Date | null;
}

interface VerifiedSegmentPayload {
  verification: HealthArchiveSegmentVerification;
  records: ArchivedHealthSample[];
}

async function verifyArchiveObject(
  bucket: R2Bucket,
  expected: ExpectedSegmentManifest,
): Promise<VerifiedSegmentPayload> {
  const errors: string[] = [];
  if (expected.erasedAt !== null && expected.erasedAt !== undefined) {
    errors.push(`HealthArchiveSegment ${expected.segmentId} is marked erased.`);
  }
  const obj = await bucket.get(expected.objectKey);
  if (!obj) {
    errors.push(`R2 object ${expected.objectKey} is missing.`);
    return {
      verification: {
        ok: false,
        segmentId: expected.segmentId,
        objectKey: expected.objectKey,
        byteSize: 0,
        sha256: "",
        sampleCount: 0,
        errors,
      },
      records: [],
    };
  }
  const bytes = toArrayBufferCopy(await obj.arrayBuffer());
  const actualSha256 = await sha256Hex(bytes);
  if (bytes.byteLength !== expected.byteSize) {
    errors.push(
      `Byte size mismatch: expected ${expected.byteSize}, got ${bytes.byteLength}.`,
    );
  }
  if (actualSha256 !== expected.sha256) {
    errors.push(
      `SHA-256 mismatch: expected ${expected.sha256}, got ${actualSha256}.`,
    );
  }
  let records: ArchivedHealthSample[];
  try {
    records = await decodeHealthArchiveSegment(bytes);
  } catch (error) {
    errors.push(
      `Failed to decode gzipped NDJSON segment: ${error instanceof Error ? error.message : String(error)}`,
    );
    return {
      verification: {
        ok: false,
        segmentId: expected.segmentId,
        objectKey: expected.objectKey,
        byteSize: bytes.byteLength,
        sha256: actualSha256,
        sampleCount: 0,
        errors,
      },
      records: [],
    };
  }

  if (records.length !== expected.sampleCount) {
    errors.push(
      `Sample count mismatch: expected ${expected.sampleCount}, got ${records.length}.`,
    );
  }

  if (records.length > 0) {
    let minStartMs = Number.POSITIVE_INFINITY;
    let maxStartMs = Number.NEGATIVE_INFINITY;
    let minEndMs = Number.POSITIVE_INFINITY;
    let maxEndMs = Number.NEGATIVE_INFINITY;
    for (const record of records) {
      const sMs = Date.parse(record.start);
      const eMs = Date.parse(record.end);
      if (sMs < minStartMs) minStartMs = sMs;
      if (sMs > maxStartMs) maxStartMs = sMs;
      if (eMs < minEndMs) minEndMs = eMs;
      if (eMs > maxEndMs) maxEndMs = eMs;
      if (record.parts > 0) {
        if (
          !record.partPayloads ||
          record.partPayloads.length !== record.parts
        ) {
          errors.push(
            `Multipart sample ${record.uuid} expected ${record.parts} partPayloads, got ${record.partPayloads?.length ?? 0}.`,
          );
        }
      }
    }
    if (minStartMs !== expected.minStart.getTime()) {
      errors.push(
        `minStart mismatch: expected ${expected.minStart.toISOString()}, got ${new Date(minStartMs).toISOString()}.`,
      );
    }
    if (maxStartMs !== expected.maxStart.getTime()) {
      errors.push(
        `maxStart mismatch: expected ${expected.maxStart.toISOString()}, got ${new Date(maxStartMs).toISOString()}.`,
      );
    }
    if (minEndMs !== expected.minEnd.getTime()) {
      errors.push(
        `minEnd mismatch: expected ${expected.minEnd.toISOString()}, got ${new Date(minEndMs).toISOString()}.`,
      );
    }
    if (maxEndMs !== expected.maxEnd.getTime()) {
      errors.push(
        `maxEnd mismatch: expected ${expected.maxEnd.toISOString()}, got ${new Date(maxEndMs).toISOString()}.`,
      );
    }
  }

  return {
    verification: {
      ok: errors.length === 0,
      segmentId: expected.segmentId,
      objectKey: expected.objectKey,
      byteSize: bytes.byteLength,
      sha256: actualSha256,
      sampleCount: records.length,
      errors,
    },
    records,
  };
}

/**
 * Verify a stored R2 health archive segment against its Postgres manifest:
 * checks object presence, exact byte size, SHA-256 digest, gzip + NDJSON
 * round-trip decoding, sample count, multipart payload completeness, and time bounds.
 */
export async function verifyHealthArchiveSegment(
  db: Database,
  bucket: R2Bucket,
  segmentId: string,
): Promise<HealthArchiveSegmentVerification> {
  const client = getDb(db);
  const [seg] = await client
    .select()
    .from(healthArchiveSegment)
    .where(eq(healthArchiveSegment.id, segmentId))
    .limit(1);
  if (!seg) {
    return {
      ok: false,
      segmentId,
      objectKey: "",
      byteSize: 0,
      sha256: "",
      sampleCount: 0,
      errors: [`HealthArchiveSegment ${segmentId} not found.`],
    };
  }
  const { verification } = await verifyArchiveObject(bucket, {
    segmentId: seg.id,
    objectKey: seg.objectKey,
    byteSize: seg.byteSize,
    sha256: seg.sha256,
    sampleCount: seg.sampleCount,
    minStart: seg.minStart,
    maxStart: seg.maxStart,
    minEnd: seg.minEnd,
    maxEnd: seg.maxEnd,
    erasedAt: seg.erasedAt,
  });
  return verification;
}

async function syncStreamTombstones(
  db: Database,
  streamId: number,
  options: {
    pruneSyncedTombstones?: boolean;
    batchSize: number;
    maxBatches?: number;
  },
): Promise<SyncHealthTombstonesResult> {
  const client = getDb(db);
  if (!options.pruneSyncedTombstones) {
    const result = await client.execute<{ uuid: string }>(sql`
      INSERT INTO "HealthReadingTombstone" ("streamId", uuid, "activeMonthKey", "updatedAt")
      SELECT r."streamId", r.uuid, NULL, now()
      FROM "HealthReading" r
      WHERE r."streamId" = ${streamId}
        AND r.start IS NULL
      ON CONFLICT ("streamId", uuid) DO UPDATE SET
        "activeMonthKey" = NULL,
        "updatedAt" = now()
      WHERE "HealthReadingTombstone"."activeMonthKey" IS NOT NULL
      RETURNING uuid::text AS uuid
    `);
    return { syncedCount: result.rows.length, prunedCount: 0 };
  }

  let syncedCount = 0;
  let prunedCount = 0;
  const maxBatches = options.maxBatches ?? Number.POSITIVE_INFINITY;
  for (let batchNum = 0; batchNum < maxBatches; batchNum++) {
    const res = await client.execute<{
      syncedCount: number;
      prunedCount: number;
    }>(sql`
      WITH batch AS (
        SELECT r."streamId", r.uuid
        FROM "HealthReading" r
        WHERE r."streamId" = ${streamId}
          AND r.start IS NULL
        LIMIT ${options.batchSize}
      ),
      synced AS (
        INSERT INTO "HealthReadingTombstone" ("streamId", uuid, "activeMonthKey", "updatedAt")
        SELECT b."streamId", b.uuid, NULL, now()
        FROM batch b
        ON CONFLICT ("streamId", uuid) DO UPDATE SET
          "activeMonthKey" = NULL,
          "updatedAt" = now()
        RETURNING "streamId", uuid
      ),
      deleted AS (
        DELETE FROM "HealthReading" r
        USING synced s
        WHERE r."streamId" = s."streamId"
          AND r.uuid = s.uuid
          AND r.start IS NULL
        RETURNING r.uuid
      )
      SELECT
        (SELECT count(*)::int FROM synced) AS "syncedCount",
        (SELECT count(*)::int FROM deleted) AS "prunedCount"
    `);
    const row = res.rows[0];
    const batchSynced = Number(row?.syncedCount ?? 0);
    const batchPruned = Number(row?.prunedCount ?? 0);
    syncedCount += batchSynced;
    prunedCount += batchPruned;
    if (batchSynced < options.batchSize) break;
  }
  return { syncedCount, prunedCount };
}

/**
 * Copy any legacy tombstoned `HealthReading` rows (`start IS NULL`) for one
 * stream (or all streams when omitted) into `"HealthReadingTombstone"`
 * (`activeMonthKey = NULL`). When `pruneSyncedTombstones` is true, deletes the
 * synced legacy tombstone rows from `"HealthReading"` in bounded batches under
 * the stream's advisory locks.
 */
export async function syncHealthTombstones(
  db: Database,
  streamId?: number,
  options: { pruneSyncedTombstones?: boolean; batchSize?: number } = {},
): Promise<SyncHealthTombstonesResult> {
  const batchSize = Math.max(1, options.batchSize ?? TOMBSTONE_SYNC_BATCH_SIZE);
  if (streamId !== undefined) {
    return syncStreamTombstones(db, streamId, {
      pruneSyncedTombstones: options.pruneSyncedTombstones,
      batchSize,
    });
  }

  // Probe per-stream via HealthReading_time (streamId, start) instead of
  // scanning the entire HealthReading table.
  const client = getDb(db);
  const streamsWithLegacyTombstones = await client.execute<{
    id: number;
    memberId: LedgerPartyId;
    type: string;
  }>(sql`
    SELECT s.id, s."memberId", s.type
    FROM "HealthStream" s
    WHERE EXISTS (
      SELECT 1
      FROM "HealthReading" r
      WHERE r."streamId" = s.id
        AND r.start IS NULL
    )
    ORDER BY s.id ASC
  `);

  let syncedCount = 0;
  let prunedCount = 0;
  let remainingBatches = TOMBSTONE_SYNC_MAX_BATCHES_PER_PASS;

  for (const s of streamsWithLegacyTombstones.rows) {
    if (options.pruneSyncedTombstones) {
      if (remainingBatches <= 0) break;
      const result = await withTransactionDatabase(db, async (tx) => {
        const txClient = getDb(tx);
        await advisoryXactLock(txClient, "health-member", s.memberId, "shared");
        await advisoryXactLock(
          txClient,
          "health-type",
          `${s.memberId}/${s.type}`,
        );
        return syncStreamTombstones(tx, Number(s.id), {
          pruneSyncedTombstones: true,
          batchSize,
          maxBatches: remainingBatches,
        });
      });
      syncedCount += result.syncedCount;
      prunedCount += result.prunedCount;
      const batchesUsed = Math.max(
        1,
        Math.ceil(result.syncedCount / batchSize),
      );
      remainingBatches -= batchesUsed;
    } else {
      const result = await syncStreamTombstones(db, Number(s.id), {
        pruneSyncedTombstones: false,
        batchSize,
      });
      syncedCount += result.syncedCount;
    }
  }

  return { syncedCount, prunedCount };
}

async function supersedeLiveMonthSegments(
  txClient: ReturnType<typeof getDb>,
  streamId: number,
  memberId: LedgerPartyId,
  monthKey: string,
  now: Date,
): Promise<void> {
  const supersededRows = await txClient
    .update(healthArchiveSegment)
    .set({ supersededAt: now })
    .where(
      and(
        eq(healthArchiveSegment.streamId, streamId),
        eq(healthArchiveSegment.monthKey, monthKey),
        isNull(healthArchiveSegment.supersededAt),
        isNull(healthArchiveSegment.erasedAt),
      ),
    )
    .returning({ objectKey: healthArchiveSegment.objectKey });
  if (supersededRows.length === 0) return;
  await txClient
    .insert(healthArchiveDeletion)
    .values(
      supersededRows.map((row) => ({
        objectKey: row.objectKey,
        memberId,
      })),
    )
    .onConflictDoNothing();
}

async function pruneMonthHotRows(
  txClient: ReturnType<typeof getDb>,
  streamId: number,
  uuids: readonly string[],
  monthStart: Date,
  nextMonthStart: Date,
): Promise<{ prunedReadings: number; prunedParts: number }> {
  let prunedReadings = 0;
  let prunedParts = 0;
  for (let i = 0; i < uuids.length; i += PRUNE_CHUNK_SIZE) {
    const chunk = uuids.slice(i, i + PRUNE_CHUNK_SIZE);
    const deletedParts = await txClient
      .delete(healthReadingPart)
      .where(
        and(
          eq(healthReadingPart.streamId, streamId),
          inArray(healthReadingPart.uuid, chunk),
        ),
      )
      .returning({ uuid: healthReadingPart.uuid });
    prunedParts += deletedParts.length;

    const deletedReadings = await txClient
      .delete(healthReading)
      .where(
        and(
          eq(healthReading.streamId, streamId),
          inArray(healthReading.uuid, chunk),
          gte(healthReading.start, monthStart),
          lt(healthReading.start, nextMonthStart),
        ),
      )
      .returning({ uuid: healthReading.uuid });
    prunedReadings += deletedReadings.length;
  }
  return { prunedReadings, prunedParts };
}

/**
 * Archive one stream-month from `HealthReading` (+ `HealthOrigin` + `HealthReadingPart`)
 * into an immutable versioned gzipped NDJSON segment in `ARCHIVE_BUCKET`,
 * verify the written object's byte size, SHA-256, and round-trip decode BEFORE
 * publication, supersede any prior live segment for `(streamId, monthKey)` and
 * enqueue its R2 key in `HealthArchiveDeletion`, and optionally prune the
 * verified archived hot rows when `pruneAfterArchive` is true and the stream's
 * `HealthDay` v2 rollup is complete.
 */
export async function archiveHealthStreamMonth(
  db: Database,
  bucket: R2Bucket,
  input: { streamId: number; monthKey: string; pruneAfterArchive?: boolean },
): Promise<ArchiveHealthStreamMonthResult | null> {
  const { streamId, monthKey, pruneAfterArchive = false } = input;
  const { monthStart, nextMonthStart } = monthKeyBounds(monthKey);

  // Look up the stream and persist a durable cleanup reservation in
  // HealthArchiveDeletion BEFORE any bytes touch R2. If the upload,
  // verification, transaction, or process crashes mid-flight, the reserved key
  // remains discoverable by disconnectHealth(erase) and background outbox drain.
  const [initialStream] = await getDb(db)
    .select({
      id: healthStream.id,
      memberId: healthStream.memberId,
      type: healthStream.type,
    })
    .from(healthStream)
    .where(eq(healthStream.id, streamId))
    .limit(1);
  if (!initialStream) {
    throw new Error(`HealthStream ${streamId} not found.`);
  }

  const segmentId = crypto.randomUUID();
  const objectKey = healthArchiveObjectKey(
    initialStream.memberId,
    streamId,
    monthKey,
    segmentId,
  );
  await getDb(db)
    .insert(healthArchiveDeletion)
    .values({ objectKey, memberId: initialStream.memberId })
    .onConflictDoNothing();

  try {
    return await withTransactionDatabase(db, async (tx) => {
      const txClient = getDb(tx);

      // Acquire member-shared then type-exclusive locks BEFORE reading samples
      // and hold both through R2 upload, pre-publication verification,
      // HealthArchiveSegment publication, and optional verified pruning so
      // archival cannot race with consent erasure or concurrent uploads.
      await advisoryXactLock(
        txClient,
        "health-member",
        initialStream.memberId,
        "shared",
      );
      await advisoryXactLock(
        txClient,
        "health-type",
        `${initialStream.memberId}/${initialStream.type}`,
      );
      // Coordinate with drainPendingHealthArchiveDeletions via a per-object
      // exclusive transaction lock so no drainer can delete this object while
      // upload, verification, or publication is still in flight.
      await advisoryXactLock(txClient, "health-archive-object", objectKey);

      // Re-verify stream still exists under all locks (guards against concurrent erase).
      const [streamRow] = await txClient
        .select({
          id: healthStream.id,
          memberId: healthStream.memberId,
          type: healthStream.type,
          daysRolledUp: healthStream.daysRolledUp,
          rollupVersion: healthStream.rollupVersion,
        })
        .from(healthStream)
        .where(eq(healthStream.id, streamId))
        .limit(1);
      if (!streamRow) {
        throw new Error(`HealthStream ${streamId} was erased during archival.`);
      }

      // Ensure our pre-upload cleanup reservation is still present under the
      // per-object lock before any bytes are written to R2.
      const [reservation] = await txClient
        .select({ objectKey: healthArchiveDeletion.objectKey })
        .from(healthArchiveDeletion)
        .where(eq(healthArchiveDeletion.objectKey, objectKey))
        .limit(1);
      if (!reservation) {
        throw new Error(
          `Pre-upload cleanup reservation for ${objectKey} was cleared before lock acquisition.`,
        );
      }

      // Sync any legacy tombstones (`start IS NULL`) for this stream into
      // HealthReadingTombstone (and prune them when pruneAfterArchive is true).
      await syncHealthTombstones(tx, streamId, {
        pruneSyncedTombstones: pruneAfterArchive,
      });

      const [liveRows, existingLiveSegments] = await Promise.all([
        txClient
          .select({
            uuid: healthReading.uuid,
            start: healthReading.start,
            end: healthReading.end,
            value: healthReading.value,
            source: healthOrigin.source,
            unit: healthOrigin.unit,
            envelope: healthOrigin.envelope,
            parts: healthReading.parts,
            flags: healthReading.flags,
            label: healthReading.label,
            extra: healthReading.extra,
          })
          .from(healthReading)
          .innerJoin(healthOrigin, eq(healthOrigin.id, healthReading.originId))
          .where(
            and(
              eq(healthReading.streamId, streamId),
              isNotNull(healthReading.start),
              isNotNull(healthReading.end),
              gte(healthReading.start, monthStart),
              lt(healthReading.start, nextMonthStart),
            ),
          )
          .orderBy(desc(healthReading.start), desc(healthReading.uuid)),
        txClient
          .select()
          .from(healthArchiveSegment)
          .where(
            and(
              eq(healthArchiveSegment.streamId, streamId),
              eq(healthArchiveSegment.monthKey, monthKey),
              isNull(healthArchiveSegment.supersededAt),
              isNull(healthArchiveSegment.erasedAt),
            ),
          )
          .orderBy(desc(healthArchiveSegment.generation))
          .limit(1),
      ]);

      const prevLiveSegment = existingLiveSegments[0] ?? null;

      const multipartUuids = liveRows
        .filter((row) => row.parts > 0)
        .map((row) => row.uuid);
      const partsByUuid = new Map<string, string[]>();
      if (multipartUuids.length > 0) {
        const partRows = await txClient
          .select({
            uuid: healthReadingPart.uuid,
            index: healthReadingPart.index,
            data: healthReadingPart.data,
          })
          .from(healthReadingPart)
          .where(
            and(
              eq(healthReadingPart.streamId, streamId),
              inArray(healthReadingPart.uuid, multipartUuids),
            ),
          )
          .orderBy(asc(healthReadingPart.uuid), asc(healthReadingPart.index));
        for (const partRow of partRows) {
          const key = partRow.uuid.toLowerCase();
          let list = partsByUuid.get(key);
          if (!list) {
            list = [];
            partsByUuid.set(key, list);
          }
          list.push(partRow.data);
        }
      }

      // Merge hot rows over surviving samples from the single current live
      // segment for this stream-month (if any).
      const mergedByUuid = new Map<string, ArchivedHealthSample>();
      const hotLiveUuids = new Set<string>();
      for (const row of liveRows) {
        const uuid = row.uuid.toLowerCase();
        hotLiveUuids.add(uuid);
        const partPayloads =
          row.parts > 0 ? (partsByUuid.get(uuid) ?? []) : undefined;
        if (row.parts > 0 && partPayloads?.length !== row.parts) {
          throw createAppError(
            "HEALTH_UPLOAD_INVALID",
            `Incomplete multipart sample ${uuid} in stream ${streamId}: expected ${row.parts} parts, found ${partPayloads?.length ?? 0}.`,
          );
        }
        mergedByUuid.set(uuid, {
          uuid,
          start: row.start!.toISOString(),
          end: row.end!.toISOString(),
          value: row.value,
          source: row.source,
          unit: row.unit,
          envelope: row.envelope,
          parts: row.parts,
          flags: row.flags,
          label: row.label,
          extra: row.extra,
          ...(partPayloads ? { partPayloads } : {}),
        });
      }

      if (prevLiveSegment) {
        const prevRecords = await readArchiveSegmentRecords(
          bucket,
          prevLiveSegment.objectKey,
        );
        if (!prevRecords) {
          throw new Error(
            `Live archive object ${prevLiveSegment.objectKey} missing from R2 while compacting ${monthKey}.`,
          );
        }
        const candidateRecs: ArchivedHealthSample[] = [];
        for (const rec of prevRecords) {
          const uuid = rec.uuid.toLowerCase();
          if (!mergedByUuid.has(uuid)) {
            candidateRecs.push({ ...rec, uuid });
          }
        }
        if (candidateRecs.length > 0) {
          const candidateUuids = candidateRecs.map((rec) => rec.uuid);
          const hotShadowed = await txClient
            .select({ uuid: healthReading.uuid })
            .from(healthReading)
            .where(
              and(
                eq(healthReading.streamId, streamId),
                inArray(healthReading.uuid, candidateUuids),
              ),
            );
          const shadowedSet = new Set(
            hotShadowed.map((row) => row.uuid.toLowerCase()),
          );
          for (const rec of candidateRecs) {
            if (shadowedSet.has(rec.uuid)) continue;
            mergedByUuid.set(rec.uuid, rec);
          }
        }
      }

      // Filter out any UUID in HealthReadingTombstone that is permanently
      // deleted (`activeMonthKey IS NULL`) or moved to another month
      // (`activeMonthKey <> monthKey`).
      const tombstonedHotUuids: string[] = [];
      if (mergedByUuid.size > 0) {
        const allMergedUuids = [...mergedByUuid.keys()];
        for (let i = 0; i < allMergedUuids.length; i += PRUNE_CHUNK_SIZE) {
          const chunk = allMergedUuids.slice(i, i + PRUNE_CHUNK_SIZE);
          const tombstones = await txClient
            .select({
              uuid: healthReadingTombstone.uuid,
              activeMonthKey: healthReadingTombstone.activeMonthKey,
            })
            .from(healthReadingTombstone)
            .where(
              and(
                eq(healthReadingTombstone.streamId, streamId),
                inArray(healthReadingTombstone.uuid, chunk),
              ),
            );
          for (const row of tombstones) {
            const uuid = row.uuid.toLowerCase();
            if (
              row.activeMonthKey === null ||
              row.activeMonthKey !== monthKey
            ) {
              mergedByUuid.delete(uuid);
              if (row.activeMonthKey === null && hotLiveUuids.has(uuid)) {
                tombstonedHotUuids.push(uuid);
              }
            }
          }
        }
      }

      const canPrune =
        pruneAfterArchive &&
        streamRow.rollupVersion >= CURRENT_HEALTH_ROLLUP_VERSION &&
        streamRow.daysRolledUp;

      const finalSamples = [...mergedByUuid.values()].sort(compareSamplesDesc);
      if (finalSamples.length === 0) {
        // Supersede any prior live segment whose samples were all deleted/moved.
        if (prevLiveSegment) {
          await supersedeLiveMonthSegments(
            txClient,
            streamId,
            streamRow.memberId,
            monthKey,
            new Date(),
          );
        }
        if (canPrune && tombstonedHotUuids.length > 0) {
          await pruneMonthHotRows(
            txClient,
            streamId,
            tombstonedHotUuids,
            monthStart,
            nextMonthStart,
          );
        }
        // Nothing was uploaded to R2; release the unused cleanup reservation.
        await txClient
          .delete(healthArchiveDeletion)
          .where(eq(healthArchiveDeletion.objectKey, objectKey));
        return null;
      }

      let minStartMs = Number.POSITIVE_INFINITY;
      let maxStartMs = Number.NEGATIVE_INFINITY;
      let minEndMs = Number.POSITIVE_INFINITY;
      let maxEndMs = Number.NEGATIVE_INFINITY;
      for (const sample of finalSamples) {
        const sMs = Date.parse(sample.start);
        const eMs = Date.parse(sample.end);
        if (sMs < minStartMs) minStartMs = sMs;
        if (sMs > maxStartMs) maxStartMs = sMs;
        if (eMs < minEndMs) minEndMs = eMs;
        if (eMs > maxEndMs) maxEndMs = eMs;
      }

      const minStart = new Date(minStartMs);
      const maxStart = new Date(maxStartMs);
      const minEnd = new Date(minEndMs);
      const maxEnd = new Date(maxEndMs);

      const [latestGenRow] = await txClient
        .select({ generation: healthArchiveSegment.generation })
        .from(healthArchiveSegment)
        .where(
          and(
            eq(healthArchiveSegment.streamId, streamId),
            eq(healthArchiveSegment.monthKey, monthKey),
          ),
        )
        .orderBy(desc(healthArchiveSegment.generation))
        .limit(1);
      const committedGeneration = (latestGenRow?.generation ?? 0) + 1;
      const encoded = await encodeHealthArchiveSegment(finalSamples);

      await bucket.put(objectKey, encoded.bytes, {
        httpMetadata: {
          contentType: "application/x-ndjson",
          contentEncoding: "gzip",
        },
        customMetadata: {
          sha256: encoded.sha256,
          streamId: String(streamId),
          monthKey,
          generation: String(committedGeneration),
          sampleCount: String(encoded.sampleCount),
        },
      });

      // Verify R2 object integrity BEFORE publishing HealthArchiveSegment or
      // pruning any hot rows. Any mismatch rolls back without mutating Postgres
      // while the pre-committed HealthArchiveDeletion reservation guarantees
      // durable cleanup even if immediate deletion or the process fails.
      const { verification } = await verifyArchiveObject(bucket, {
        segmentId,
        objectKey,
        byteSize: encoded.byteSize,
        sha256: encoded.sha256,
        sampleCount: encoded.sampleCount,
        minStart,
        maxStart,
        minEnd,
        maxEnd,
        erasedAt: null,
      });
      if (!verification.ok) {
        throw new Error(
          `Archived segment ${segmentId} failed verification: ${verification.errors.join("; ")}`,
        );
      }

      const now = new Date();
      // 1) Mark any prior live segment for (streamId, monthKey) as superseded
      //    and enqueue its R2 object key into HealthArchiveDeletion so the
      //    unique partial index admits the new live segment and the old R2
      //    object is durably deleted by drainPendingHealthArchiveDeletions.
      await supersedeLiveMonthSegments(
        txClient,
        streamId,
        streamRow.memberId,
        monthKey,
        now,
      );

      // 2) Insert the new live HealthArchiveSegment.
      const [createdSegment] = await txClient
        .insert(healthArchiveSegment)
        .values({
          id: segmentId,
          streamId,
          monthKey,
          generation: committedGeneration,
          objectKey,
          byteSize: encoded.byteSize,
          sampleCount: encoded.sampleCount,
          minStart,
          maxStart,
          minEnd,
          maxEnd,
          sha256: encoded.sha256,
          archivedAt: now,
          supersededAt: null,
          erasedAt: null,
        })
        .returning();

      // 3) Release the pre-upload cleanup reservation atomically with segment publication.
      await txClient
        .delete(healthArchiveDeletion)
        .where(eq(healthArchiveDeletion.objectKey, objectKey));

      // 4) Verified prune: ONLY when pruneAfterArchive is true AND HealthDay v2
      //    rollup is complete on this stream, delete the exact archived hot
      //    HealthReadingPart and HealthReading rows for this month.
      let prunedReadings = 0;
      let prunedParts = 0;
      if (canPrune) {
        const archivedHotUuids = [
          ...finalSamples
            .filter((sample) => hotLiveUuids.has(sample.uuid))
            .map((sample) => sample.uuid),
          ...tombstonedHotUuids,
        ];
        const pruned = await pruneMonthHotRows(
          txClient,
          streamId,
          archivedHotUuids,
          monthStart,
          nextMonthStart,
        );
        prunedReadings = pruned.prunedReadings;
        prunedParts = pruned.prunedParts;
      }

      // Expand already-initialized HealthCoverage bounds without fabricating
      // incomplete bounds from a single month on legacy rows where earliest/latest
      // is still NULL (healthStatus falls back to full-stream bounds until backfill).
      const ignoreBefore =
        streamRow.type === "HKActivitySummaryTypeIdentifier"
          ? new Date("2014-01-01T00:00:00.000Z")
          : null;
      const validStarts = finalSamples
        .map((s) => new Date(s.start))
        .filter((d) => !ignoreBefore || d >= ignoreBefore);
      if (validStarts.length > 0) {
        const minValid = new Date(
          Math.min(...validStarts.map((d) => d.getTime())),
        );
        const maxValid = new Date(
          Math.max(...validStarts.map((d) => d.getTime())),
        );
        await txClient
          .update(healthCoverage)
          .set({
            earliest: sql`CASE WHEN ${healthCoverage.earliest} IS NULL THEN NULL ELSE LEAST(${healthCoverage.earliest}, ${minValid}) END`,
            latest: sql`CASE WHEN ${healthCoverage.latest} IS NULL THEN NULL ELSE GREATEST(${healthCoverage.latest}, ${maxValid}) END`,
          })
          .where(
            and(
              eq(healthCoverage.memberId, streamRow.memberId),
              eq(healthCoverage.type, streamRow.type),
            ),
          );
      }

      return {
        segment: createdSegment!,
        verification,
        prunedReadings,
        prunedParts,
      };
    });
  } catch (error) {
    // Attempt immediate cleanup via the durable HealthArchiveDeletion outbox.
    // If R2 deletion fails (or if the process crashed before reaching catch),
    // the pre-committed HealthArchiveDeletion row remains for periodic drain
    // and future disconnectHealth(erase) retries.
    await drainPendingHealthArchiveDeletions(db, bucket, {
      memberId: initialStream.memberId,
      objectKeys: [objectKey],
    }).catch((cleanupError) => {
      // SILENT: durable outbox row remains in Postgres; rethrow original error below.
      log.error("Failed to drain rollback archive deletion outbox", {
        objectKey,
        error: cleanupError,
      });
    });
    throw error;
  }
}

/**
 * Find pending stream-months with unarchived hot rows in `HealthReading`
 * (by default strictly closed UTC months older than `HEALTH_HOT_RETENTION_DAYS`)
 * and archive up to `maxMonths` segments, optionally pruning verified hot rows
 * once each stream's `HealthDay` v2 rollup is complete.
 */
export async function archivePendingHealthReadings(
  db: Database,
  bucket: R2Bucket,
  options: {
    maxMonths?: number;
    hotRetentionDays?: number;
    pruneAfterArchive?: boolean;
    includeHot?: boolean;
  } = {},
): Promise<ArchivePendingHealthReadingsResult> {
  const maxMonths = Math.max(1, options.maxMonths ?? 12);
  const hotRetentionDays = Math.max(
    0,
    options.hotRetentionDays ?? HEALTH_HOT_RETENTION_DAYS,
  );
  const pruneAfterArchive = options.pruneAfterArchive ?? false;
  const includeHot = options.includeHot ?? false;

  const { prunedCount: prunedTombstones } = await syncHealthTombstones(
    db,
    undefined,
    { pruneSyncedTombstones: pruneAfterArchive },
  );

  const client = getDb(db);
  let cutoff: Date | null = null;
  if (!includeHot) {
    const unit = "month";
    const cutoffRes = await client.execute<{ cutoff: Date | string }>(sql`
      SELECT date_trunc(${unit}, now() AT TIME ZONE 'UTC' - make_interval(days => ${hotRetentionDays})) AS cutoff
    `);
    const raw = cutoffRes.rows[0]?.cutoff;
    cutoff =
      raw instanceof Date
        ? raw
        : raw
          ? new Date(`${String(raw).replace(" ", "T")}Z`)
          : healthHotRetentionCutoff(hotRetentionDays);
  }

  const eligibleStreams = await client
    .select({ id: healthStream.id })
    .from(healthStream)
    .where(
      pruneAfterArchive
        ? and(
            eq(healthStream.daysRolledUp, true),
            gte(healthStream.rollupVersion, CURRENT_HEALTH_ROLLUP_VERSION),
          )
        : undefined,
    )
    .orderBy(asc(healthStream.id));

  // When not pruning hot rows (e.g. archive-only mode), skip stream-months that
  // already have a live HealthArchiveSegment so repeated passes advance cleanly.
  const liveSegmentKeys = new Set<string>();
  if (!pruneAfterArchive && eligibleStreams.length > 0) {
    const liveSegs = await client
      .select({
        streamId: healthArchiveSegment.streamId,
        monthKey: healthArchiveSegment.monthKey,
      })
      .from(healthArchiveSegment)
      .where(
        and(
          isNull(healthArchiveSegment.supersededAt),
          isNull(healthArchiveSegment.erasedAt),
        ),
      );
    for (const seg of liveSegs) {
      liveSegmentKeys.add(`${seg.streamId}:${seg.monthKey}`);
    }
  }

  // Index skip-scan per stream using HealthReading_time (streamId, start):
  // touches O(maxMonths + streams) B-tree entries instead of scanning millions of rows.
  const targets: Array<{ streamId: number; monthKey: string }> = [];
  for (const s of eligibleStreams) {
    if (targets.length >= maxMonths + 1) break;
    let afterStart: Date | undefined;
    while (targets.length < maxMonths + 1) {
      const [row] = await client
        .select({ start: healthReading.start })
        .from(healthReading)
        .where(
          and(
            eq(healthReading.streamId, s.id),
            isNotNull(healthReading.start),
            cutoff ? lt(healthReading.start, cutoff) : undefined,
            afterStart ? gte(healthReading.start, afterStart) : undefined,
          ),
        )
        .orderBy(asc(healthReading.start))
        .limit(1);
      if (!row?.start) break;
      const monthKey = utcMonthKey(row.start);
      const { nextMonthStart } = monthKeyBounds(monthKey);
      if (pruneAfterArchive || !liveSegmentKeys.has(`${s.id}:${monthKey}`)) {
        targets.push({ streamId: s.id, monthKey });
      }
      afterStart = nextMonthStart;
    }
  }

  const more = targets.length > maxMonths;
  const batch = targets.slice(0, maxMonths);
  const segments: HealthArchiveSegmentRow[] = [];
  let archivedSamples = 0;
  let prunedReadings = 0;
  let prunedParts = 0;

  for (const target of batch) {
    const result = await archiveHealthStreamMonth(db, bucket, {
      streamId: target.streamId,
      monthKey: target.monthKey,
      pruneAfterArchive,
    });
    if (result) {
      segments.push(result.segment);
      archivedSamples += result.segment.sampleCount;
      prunedReadings += result.prunedReadings;
      prunedParts += result.prunedParts;
    }
  }

  return {
    archivedMonths: segments.length,
    archivedSamples,
    prunedReadings,
    prunedParts,
    prunedTombstones,
    segments,
    more,
  };
}

/**
 * Verify an archived R2 segment ONCE into verified in-memory samples and
 * losslessly restore its surviving samples, origins, and multipart payloads
 * back into `HealthReading` / `HealthReadingPart`.
 * Idempotent on conflict and strictly honors `HealthArchiveSegment.supersededAt`,
 * hot `HealthReading` rows, and `HealthReadingTombstone` (deletes & cross-month moves).
 */
export async function verifyAndRestoreHealthSegment(
  db: Database,
  bucket: R2Bucket,
  segmentId: string,
): Promise<RestoreHealthSegmentResult> {
  const client = getDb(db);
  const [seg] = await client
    .select({
      id: healthArchiveSegment.id,
      streamId: healthArchiveSegment.streamId,
      monthKey: healthArchiveSegment.monthKey,
      objectKey: healthArchiveSegment.objectKey,
      byteSize: healthArchiveSegment.byteSize,
      sha256: healthArchiveSegment.sha256,
      sampleCount: healthArchiveSegment.sampleCount,
      minStart: healthArchiveSegment.minStart,
      maxStart: healthArchiveSegment.maxStart,
      minEnd: healthArchiveSegment.minEnd,
      maxEnd: healthArchiveSegment.maxEnd,
      supersededAt: healthArchiveSegment.supersededAt,
      erasedAt: healthArchiveSegment.erasedAt,
      memberId: healthStream.memberId,
      type: healthStream.type,
    })
    .from(healthArchiveSegment)
    .innerJoin(healthStream, eq(healthStream.id, healthArchiveSegment.streamId))
    .where(eq(healthArchiveSegment.id, segmentId))
    .limit(1);
  if (!seg) {
    throw new Error(`HealthArchiveSegment ${segmentId} not found.`);
  }

  const { verification, records } = await verifyArchiveObject(bucket, {
    segmentId: seg.id,
    objectKey: seg.objectKey,
    byteSize: seg.byteSize,
    sha256: seg.sha256,
    sampleCount: seg.sampleCount,
    minStart: seg.minStart,
    maxStart: seg.maxStart,
    minEnd: seg.minEnd,
    maxEnd: seg.maxEnd,
    erasedAt: seg.erasedAt,
  });
  if (!verification.ok) {
    throw new Error(
      `Cannot restore segment ${segmentId}: ${verification.errors.join("; ")}`,
    );
  }

  return withTransactionDatabase(db, async (tx) => {
    const txClient = getDb(tx);
    await advisoryXactLock(txClient, "health-member", seg.memberId, "shared");
    await advisoryXactLock(
      txClient,
      "health-type",
      `${seg.memberId}/${seg.type}`,
    );

    const [liveSeg] = await txClient
      .select({
        id: healthArchiveSegment.id,
        supersededAt: healthArchiveSegment.supersededAt,
      })
      .from(healthArchiveSegment)
      .where(
        and(
          eq(healthArchiveSegment.id, segmentId),
          isNull(healthArchiveSegment.erasedAt),
        ),
      )
      .limit(1);
    if (!liveSeg) {
      throw new Error(
        `HealthArchiveSegment ${segmentId} was erased during restore.`,
      );
    }

    // A superseded segment has been replaced by a newer generation for this
    // stream-month; never restore samples from it.
    if (liveSeg.supersededAt !== null) {
      return {
        segmentId: seg.id,
        verified: true,
        totalInSegment: records.length,
        restoredSamples: 0,
        skippedTombstones: 0,
        skippedExisting: 0,
        skippedSuperseded: records.length,
        restoredParts: 0,
      };
    }

    const uuids = records.map((r) => r.uuid.toLowerCase());
    const tombstoned = new Set<string>();
    const movedElsewhere = new Set<string>();
    const existingLive = new Set<string>();

    if (uuids.length > 0) {
      for (let i = 0; i < uuids.length; i += PRUNE_CHUNK_SIZE) {
        const chunk = uuids.slice(i, i + PRUNE_CHUNK_SIZE);
        const [existingReadings, tombstoneRows] = await Promise.all([
          txClient
            .select({ uuid: healthReading.uuid, start: healthReading.start })
            .from(healthReading)
            .where(
              and(
                eq(healthReading.streamId, seg.streamId),
                inArray(healthReading.uuid, chunk),
              ),
            ),
          txClient
            .select({
              uuid: healthReadingTombstone.uuid,
              activeMonthKey: healthReadingTombstone.activeMonthKey,
            })
            .from(healthReadingTombstone)
            .where(
              and(
                eq(healthReadingTombstone.streamId, seg.streamId),
                inArray(healthReadingTombstone.uuid, chunk),
              ),
            ),
        ]);
        for (const row of tombstoneRows) {
          const key = row.uuid.toLowerCase();
          if (row.activeMonthKey === null) tombstoned.add(key);
          else if (row.activeMonthKey !== seg.monthKey) movedElsewhere.add(key);
        }
        for (const row of existingReadings) {
          const key = row.uuid.toLowerCase();
          if (row.start === null) tombstoned.add(key);
          else existingLive.add(key);
        }
      }
    }

    let skippedTombstones = 0;
    let skippedExisting = 0;
    let skippedSuperseded = 0;
    const toRestore: ArchivedHealthSample[] = [];
    for (const record of records) {
      const key = record.uuid.toLowerCase();
      if (tombstoned.has(key)) {
        skippedTombstones++;
      } else if (existingLive.has(key)) {
        skippedExisting++;
      } else if (movedElsewhere.has(key)) {
        skippedSuperseded++;
      } else {
        toRestore.push({ ...record, uuid: key });
      }
    }

    let restoredSamples = 0;
    let restoredParts = 0;

    if (toRestore.length > 0) {
      const originsMap = new Map<string, Origin>();
      const hashByUuid = new Map<string, string>();
      for (const sample of toRestore) {
        const originObj: Origin = {
          source: sample.source,
          unit: sample.unit,
          envelope: sample.envelope,
        };
        const hash = originHash(originObj);
        originsMap.set(hash, originObj);
        hashByUuid.set(sample.uuid, hash);
      }
      const originIds = await ensureHealthOrigins(tx, seg.streamId, originsMap);

      for (let i = 0; i < toRestore.length; i += RESTORE_CHUNK_SIZE) {
        const chunk = toRestore.slice(i, i + RESTORE_CHUNK_SIZE);
        const inserted = await txClient.execute<{ uuid: string }>(sql`
          INSERT INTO "HealthReading" (
            "streamId", uuid, start, "end", value, "originId", parts, flags, label, extra
          )
          SELECT
            ${seg.streamId}, u.uuid, u.start, u."end", u.value, u."originId",
            u.parts, u.flags, u.label, u.extra
          FROM unnest(
            ${orderedArrayLiteral(chunk.map((s) => s.uuid))}::uuid[],
            ${orderedArrayLiteral(chunk.map((s) => new Date(s.start)))}::timestamp[],
            ${orderedArrayLiteral(chunk.map((s) => new Date(s.end)))}::timestamp[],
            ${orderedArrayLiteral(chunk.map((s) => s.value))}::double precision[],
            ${orderedArrayLiteral(chunk.map((s) => originIds.get(hashByUuid.get(s.uuid)!)!))}::integer[],
            ${orderedArrayLiteral(chunk.map((s) => s.parts))}::smallint[],
            ${orderedArrayLiteral(chunk.map((s) => s.flags))}::smallint[],
            ${orderedArrayLiteral(chunk.map((s) => s.label))}::text[],
            ${orderedArrayLiteral(chunk.map((s) => s.extra))}::text[]
          ) AS u(uuid, start, "end", value, "originId", parts, flags, label, extra)
          ON CONFLICT ("streamId", uuid) DO NOTHING
          RETURNING uuid::text AS uuid
        `);
        restoredSamples += inserted.rows.length;
      }

      const partValues: Array<{
        streamId: number;
        uuid: string;
        index: number;
        data: string;
      }> = [];
      for (const sample of toRestore) {
        if (sample.parts > 0 && sample.partPayloads) {
          for (const [index, data] of sample.partPayloads.entries()) {
            partValues.push({
              streamId: seg.streamId,
              uuid: sample.uuid,
              index,
              data,
            });
          }
        }
      }
      for (let i = 0; i < partValues.length; i += RESTORE_CHUNK_SIZE) {
        const chunk = partValues.slice(i, i + RESTORE_CHUNK_SIZE);
        const insertedParts = await txClient
          .insert(healthReadingPart)
          .values(chunk)
          .onConflictDoNothing()
          .returning({ uuid: healthReadingPart.uuid });
        restoredParts += insertedParts.length;
      }
    }

    return {
      segmentId: seg.id,
      verified: true,
      totalInSegment: records.length,
      restoredSamples,
      skippedTombstones,
      skippedExisting,
      skippedSuperseded,
      restoredParts,
    };
  });
}

/**
 * Drain durable `"HealthArchiveDeletion"` outbox rows against R2.
 * Each `"HealthArchiveDeletion"` row is deleted ONLY after `bucket.delete`
 * succeeds; missing bindings or R2 errors increment `attempts` and record
 * `lastError` so erased PHI keys are never lost silently.
 */
export async function drainPendingHealthArchiveDeletions(
  db: Database,
  bucket: R2Bucket | undefined,
  options: {
    memberId?: LedgerPartyId;
    objectKeys?: readonly string[];
    minAgeMs?: number;
    limit?: number;
  } = {},
): Promise<DrainPendingHealthArchiveDeletionsResult> {
  if (options.objectKeys && options.objectKeys.length === 0) {
    return { deletedCount: 0, failedCount: 0, failedKeys: [] };
  }
  const client = getDb(db);
  const cutoff =
    options.minAgeMs && options.minAgeMs > 0
      ? new Date(Date.now() - options.minAgeMs)
      : null;
  const conditions = [
    options.memberId
      ? eq(healthArchiveDeletion.memberId, options.memberId)
      : undefined,
    options.objectKeys
      ? inArray(healthArchiveDeletion.objectKey, [...options.objectKeys])
      : undefined,
    cutoff ? lte(healthArchiveDeletion.enqueuedAt, cutoff) : undefined,
    // Never delete an object that is published as a live (non-superseded, non-erased) HealthArchiveSegment.
    sql`NOT EXISTS (
      SELECT 1 FROM "HealthArchiveSegment" s
      WHERE s."objectKey" = ${healthArchiveDeletion.objectKey}
        AND s."erasedAt" IS NULL
        AND s."supersededAt" IS NULL
    )`,
  ];
  const baseQuery = client
    .select({ objectKey: healthArchiveDeletion.objectKey })
    .from(healthArchiveDeletion)
    .where(and(...conditions))
    .orderBy(asc(healthArchiveDeletion.enqueuedAt));
  const pending =
    options.limit !== undefined
      ? await baseQuery.limit(Math.max(1, options.limit))
      : await baseQuery;

  if (pending.length === 0) {
    return { deletedCount: 0, failedCount: 0, failedKeys: [] };
  }

  const allKeys = pending.map((row) => row.objectKey);
  if (!bucket) {
    const message = "ARCHIVE_BUCKET unavailable during health archive deletion";
    log.error(message, { keyCount: allKeys.length, objectKeys: allKeys });
    for (let i = 0; i < allKeys.length; i += R2_DELETE_BATCH_SIZE) {
      const batch = allKeys.slice(i, i + R2_DELETE_BATCH_SIZE);
      await client
        .update(healthArchiveDeletion)
        .set({
          attempts: sql`${healthArchiveDeletion.attempts} + 1`,
          lastError: message,
        })
        .where(inArray(healthArchiveDeletion.objectKey, batch));
    }
    return {
      deletedCount: 0,
      failedCount: allKeys.length,
      failedKeys: allKeys,
    };
  }

  let deletedCount = 0;
  const failedKeys: string[] = [];
  for (let i = 0; i < allKeys.length; i += R2_DELETE_BATCH_SIZE) {
    const batch = allKeys.slice(i, i + R2_DELETE_BATCH_SIZE);
    await withTransactionDatabase(db, async (tx) => {
      const txClient = getDb(tx);
      // Acquire the per-object exclusive lock without blocking; any key whose
      // lock is currently held belongs to an active archiveHealthStreamMonth
      // upload and MUST be skipped.
      const lockedKeys: string[] = [];
      for (const key of batch) {
        if (await tryAdvisoryXactLock(txClient, "health-archive-object", key)) {
          lockedKeys.push(key);
        }
      }
      if (lockedKeys.length === 0) return;

      // Recheck eligibility under the held per-object locks: only delete keys
      // that are still in HealthArchiveDeletion and NOT published as a live
      // (non-superseded, non-erased) HealthArchiveSegment.
      const eligibleRows = await txClient
        .select({ objectKey: healthArchiveDeletion.objectKey })
        .from(healthArchiveDeletion)
        .where(
          and(
            inArray(healthArchiveDeletion.objectKey, lockedKeys),
            sql`NOT EXISTS (
              SELECT 1 FROM "HealthArchiveSegment" s
              WHERE s."objectKey" = ${healthArchiveDeletion.objectKey}
                AND s."erasedAt" IS NULL
                AND s."supersededAt" IS NULL
            )`,
          ),
        );
      const eligibleKeys = eligibleRows.map((row) => row.objectKey);
      if (eligibleKeys.length === 0) return;

      try {
        await bucket.delete(eligibleKeys);
        await txClient
          .update(healthArchiveSegment)
          .set({ erasedAt: new Date() })
          .where(
            and(
              inArray(healthArchiveSegment.objectKey, eligibleKeys),
              isNotNull(healthArchiveSegment.supersededAt),
              isNull(healthArchiveSegment.erasedAt),
            ),
          );
        await txClient
          .delete(healthArchiveDeletion)
          .where(inArray(healthArchiveDeletion.objectKey, eligibleKeys));
        deletedCount += eligibleKeys.length;
      } catch (batchError) {
        // SILENT: batch delete failure is logged and retried per-key so every remaining key is still deleted.
        log.error("Batch R2 archive deletion failed; retrying individually", {
          batchSize: eligibleKeys.length,
          error: batchError,
        });
        for (const key of eligibleKeys) {
          try {
            await bucket.delete(key);
            await txClient
              .update(healthArchiveSegment)
              .set({ erasedAt: new Date() })
              .where(
                and(
                  eq(healthArchiveSegment.objectKey, key),
                  isNotNull(healthArchiveSegment.supersededAt),
                  isNull(healthArchiveSegment.erasedAt),
                ),
              );
            await txClient
              .delete(healthArchiveDeletion)
              .where(eq(healthArchiveDeletion.objectKey, key));
            deletedCount++;
          } catch (keyError) {
            // SILENT: failure is logged and persisted on HealthArchiveDeletion so erasure can retry later.
            const message =
              keyError instanceof Error ? keyError.message : String(keyError);
            log.error("Failed to delete erased health archive object", {
              key,
              error: keyError,
            });
            await txClient
              .update(healthArchiveDeletion)
              .set({
                attempts: sql`${healthArchiveDeletion.attempts} + 1`,
                lastError: message,
              })
              .where(eq(healthArchiveDeletion.objectKey, key));
            failedKeys.push(key);
          }
        }
      }
    });
  }
  return {
    deletedCount,
    failedCount: failedKeys.length,
    failedKeys,
  };
}
