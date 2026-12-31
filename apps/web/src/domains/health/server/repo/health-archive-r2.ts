import { createHash } from "node:crypto";

import type {
  R2Bucket,
  R2HTTPMetadata,
  R2ListOptions,
  R2MultipartOptions,
  R2MultipartUpload,
  R2Object,
  R2ObjectBody,
  R2PutOptions,
  R2UploadedPart,
} from "@cloudflare/workers-types";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  max,
  min,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import {
  advisoryXactLock,
  tryAdvisoryXactLock,
} from "~/server/db/advisory-lock";
import { arrayElement } from "~/server/db/helpers/array-param";
import {
  boundTransaction,
  getDb,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import {
  CURRENT_HEALTH_ROLLUP_VERSION,
  healthArchiveDeletion,
  healthArchiveFailure,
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
export const UUID_QUERY_CHUNK_SIZE = 2_000;
const HOT_STREAM_PAGE_SIZE = UUID_QUERY_CHUNK_SIZE;
const ENCODE_RECORD_CHUNK_SIZE = 500;
const DECODE_INPUT_CHUNK_BYTES = 64 * 1024;
/**
 * Compressed part flush threshold for streaming R2 multipart uploads (8 MiB,
 * above R2's 5 MiB minimum non-final part size). Months <= 8 MiB compressed
 * upload in one `bucket.put`; larger months stream 8 MiB parts so peak RAM
 * stays bounded regardless of month size.
 */
const R2_MULTIPART_PART_BYTES = 8 * 1024 * 1024;
const RESTORE_CHUNK_SIZE = 2_000;
const R2_DELETE_BATCH_SIZE = 1_000;
const TOMBSTONE_SYNC_BATCH_SIZE = 10_000;
const TOMBSTONE_SYNC_MAX_BATCHES_PER_PASS = 5;

const UUID_BLOOM_BITS_PER_SAMPLE = 32;
const UUID_BLOOM_MIN_BYTES = 64;
export const UUID_BLOOM_K = 22;

/**
 * Grace window during which a pre-upload `HealthArchiveDeletion` reservation
 * stays in Postgres even after an immediate `bucket.delete` attempt, so any
 * zombie late-finishing R2 `PUT` from a lost DB session is still swept later.
 */
export const PRE_UPLOAD_RESERVATION_GRACE_MS = 5 * 60_000;

const ARCHIVE_FAILURE_BACKOFF_MS = [
  5 * 60_000,
  15 * 60_000,
  45 * 60_000,
  2 * 60 * 60_000,
  6 * 60 * 60_000,
  24 * 60 * 60_000,
] as const;

const ACTIVITY_SUMMARY = "HKActivitySummaryTypeIdentifier";
const ACTIVITY_SUMMARY_MIN_DATE = new Date("2014-01-01T00:00:00.000Z");

function archiveFailureBackoffMs(attempts: number): number {
  const index = Math.max(
    0,
    Math.min(attempts - 1, ARCHIVE_FAILURE_BACKOFF_MS.length - 1),
  );
  return ARCHIVE_FAILURE_BACKOFF_MS[index]!;
}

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
  const multipartUploads = new Map<
    string,
    {
      key: string;
      httpMetadata?: R2HTTPMetadata;
      customMetadata?: Record<string, string>;
      parts: Map<number, { bytes: Uint8Array<ArrayBuffer>; etag: string }>;
    }
  >();
  let nextUploadId = 1;

  const toCopy = (raw: Uint8Array): Uint8Array<ArrayBuffer> => {
    const out = new Uint8Array(new ArrayBuffer(raw.byteLength));
    out.set(raw);
    return out;
  };

  const toBytes = async (
    value:
      | ReadableStream
      | ArrayBuffer
      | ArrayBufferView
      | string
      | Blob
      | null,
  ): Promise<Uint8Array<ArrayBuffer>> => {
    if (value === null) return new Uint8Array(new ArrayBuffer(0));
    if (typeof value === "string") {
      return toCopy(new TextEncoder().encode(value));
    }
    if (value instanceof ArrayBuffer) return toCopy(new Uint8Array(value));
    if (ArrayBuffer.isView(value)) {
      return toCopy(
        new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
      );
    }
    if (value instanceof Blob) {
      return toCopy(new Uint8Array(await value.arrayBuffer()));
    }
    return toCopy(new Uint8Array(await new Response(value).arrayBuffer()));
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

    async createMultipartUpload(
      key: string,
      options?: R2MultipartOptions,
    ): Promise<R2MultipartUpload> {
      const uploadId = `mem-mpu-${nextUploadId++}`;
      const httpMetadata: R2HTTPMetadata | undefined =
        options?.httpMetadata && !("get" in options.httpMetadata)
          ? options.httpMetadata
          : undefined;
      multipartUploads.set(uploadId, {
        key,
        httpMetadata,
        customMetadata: options?.customMetadata,
        parts: new Map(),
      });
      return fromPartial<R2MultipartUpload>({
        key,
        uploadId,
        async uploadPart(
          partNumber: number,
          value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob,
        ): Promise<R2UploadedPart> {
          const upload = multipartUploads.get(uploadId);
          if (!upload) {
            throw new Error(`Multipart upload ${uploadId} not found.`);
          }
          const bytes = await toBytes(value);
          const etag = `mem-part-${uploadId}-${partNumber}-${bytes.byteLength}`;
          upload.parts.set(partNumber, { bytes, etag });
          return { partNumber, etag };
        },
        async abort(): Promise<void> {
          multipartUploads.delete(uploadId);
        },
        async complete(uploadedParts: R2UploadedPart[]): Promise<R2Object> {
          const upload = multipartUploads.get(uploadId);
          if (!upload) {
            throw new Error(`Multipart upload ${uploadId} not found.`);
          }
          const ordered = [...uploadedParts].sort(
            (a, b) => a.partNumber - b.partNumber,
          );
          let totalBytes = 0;
          const chunks: Uint8Array<ArrayBuffer>[] = [];
          for (const partRef of ordered) {
            const storedPart = upload.parts.get(partRef.partNumber);
            if (!storedPart || storedPart.etag !== partRef.etag) {
              throw new Error(
                `Multipart part ${partRef.partNumber} missing or mismatched.`,
              );
            }
            chunks.push(storedPart.bytes);
            totalBytes += storedPart.bytes.byteLength;
          }
          const combined = new Uint8Array(new ArrayBuffer(totalBytes));
          let offset = 0;
          for (const chunk of chunks) {
            combined.set(chunk, offset);
            offset += chunk.byteLength;
          }
          const etag = `mem-${key}-${totalBytes}-${store.size + 1}`;
          const entry: StoredMemoryR2Object = {
            bytes: combined,
            httpMetadata: upload.httpMetadata,
            customMetadata: upload.customMetadata,
            etag,
            uploaded: new Date(),
          };
          store.set(key, entry);
          multipartUploads.delete(uploadId);
          return toObjectMeta(key, entry);
        },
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
function healthHotRetentionCutoff(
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

/**
 * Iterative date extrema helper that avoids `Math.min(...arr)` / `Math.max(...arr)`
 * argument-stack overflow on dense months (>100k samples).
 */
export function computeDateExtrema(
  dates: Iterable<Date>,
  minValid?: Date,
): { min: Date | null; max: Date | null } {
  const minValidMs = minValid?.getTime();
  let minMs = Number.POSITIVE_INFINITY;
  let maxMs = Number.NEGATIVE_INFINITY;
  for (const date of dates) {
    const ms = date.getTime();
    if (!Number.isFinite(ms)) continue;
    if (minValidMs !== undefined && ms < minValidMs) continue;
    if (ms < minMs) minMs = ms;
    if (ms > maxMs) maxMs = ms;
  }
  return {
    min: Number.isFinite(minMs) ? new Date(minMs) : null,
    max: Number.isFinite(maxMs) ? new Date(maxMs) : null,
  };
}

/**
 * Compute two deterministic non-negative 31-bit hashes (`h2` forced odd) for a
 * normalized lowercase UUID so `(h1 + i * h2)` for `i in [0, 21]`
 * (`<= 22 * 2^31 ≈ 4.72e10`) stays strictly non-negative and well inside JS
 * `Number.MAX_SAFE_INTEGER` and PostgreSQL `bigint`.
 */
export function uuidBloomHashes(uuid: string): [number, number] {
  const normalized = uuid.toLowerCase();
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < normalized.length; i++) {
    const c = normalized.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c ^ ((i + 1) * 0x1b);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  h1 ^= h1 >>> 16;
  h1 = Math.imul(h1, 0x85ebca6b);
  h1 ^= h1 >>> 13;
  h1 = Math.imul(h1, 0xc2b2ae35);
  h1 ^= h1 >>> 16;

  h2 ^= h2 >>> 16;
  h2 = Math.imul(h2, 0x85ebca6b);
  h2 ^= h2 >>> 13;
  h2 = Math.imul(h2, 0xc2b2ae35);
  h2 ^= h2 >>> 16;

  const u1 = h1 & 0x7fffffff;
  const u2 = (h2 & 0x7fffffff) | 1;
  return [u1, u2];
}

/**
 * Allocate a zero-initialized UUID Bloom filter sized for `expectedSamples` at
 * 32 bits/sample rounded to full bytes (minimum 64 bytes / 512 bits).
 */
function createUuidBloomFilter(expectedSamples: number): Uint8Array {
  const byteLength = Math.max(
    UUID_BLOOM_MIN_BYTES,
    Math.ceil((Math.max(0, expectedSamples) * UUID_BLOOM_BITS_PER_SAMPLE) / 8),
  );
  return new Uint8Array(byteLength);
}

/**
 * Set all `UUID_BLOOM_K` (22) bit positions for a UUID using bit layout
 * `buf[pos >> 3] |= 1 << (pos & 7)`, matching PostgreSQL `get_bit(bytea, pos)`.
 */
function addUuidToBloomFilter(buf: Uint8Array, uuid: string): void {
  const bitCount = buf.byteLength * 8;
  if (bitCount === 0) return;
  const [h1, h2] = uuidBloomHashes(uuid);
  for (let i = 0; i < UUID_BLOOM_K; i++) {
    const pos = (h1 + i * h2) % bitCount;
    buf[pos >> 3] = buf[pos >> 3]! | (1 << (pos & 7));
  }
}

/**
 * Build a deterministic per-segment UUID Bloom filter: 32 bits/sample rounded
 * to full bytes (minimum 64 bytes / 512 bits), `k = 22` hash probes (`p ≈ 2.1e-7`),
 * and bit layout `buf[pos >> 3] |= 1 << (pos & 7)` matching PostgreSQL `get_bit(bytea, pos)`.
 */
export function buildUuidBloomFilter(uuids: Iterable<string>): Uint8Array {
  const unique = new Set<string>();
  for (const uuid of uuids) unique.add(uuid.toLowerCase());
  const buf = createUuidBloomFilter(unique.size);
  for (const uuid of unique) {
    addUuidToBloomFilter(buf, uuid);
  }
  return buf;
}

export interface CandidateLiveSegment {
  id: string;
  monthKey: string;
  objectKey: string;
  byteSize: number;
  minStart: Date;
  maxStart: Date;
}

/**
 * Evaluate all 22 Bloom filter `get_bit` probes inside PostgreSQL across every
 * live `HealthArchiveSegment` for `streamId` without transferring any `bytea`
 * bytes over Hyperdrive. Segments with `uuidBloom IS NULL` or 0 bytes match
 * conservatively so zero false negatives ever occur.
 */
export async function findCandidateLiveSegmentsForUuids(
  db: Database,
  streamId: number,
  uuids: readonly string[],
): Promise<CandidateLiveSegment[]> {
  if (uuids.length === 0) return [];
  const uniqueUuids = [...new Set(uuids.map((u) => u.toLowerCase()))];
  const client = getDb(db);
  const matchedById = new Map<string, CandidateLiveSegment>();

  for (let i = 0; i < uniqueUuids.length; i += UUID_QUERY_CHUNK_SIZE) {
    const chunk = uniqueUuids.slice(i, i + UUID_QUERY_CHUNK_SIZE);
    const h1Values: number[] = [];
    const h2Values: number[] = [];
    for (const uuid of chunk) {
      const [h1, h2] = uuidBloomHashes(uuid);
      h1Values.push(h1);
      h2Values.push(h2);
    }
    const res = await client.execute<{
      id: string;
      monthKey: string;
      objectKey: string;
      byteSize: number;
      minStart: Date | string;
      maxStart: Date | string;
    }>(sql`
      WITH probes(h1, h2) AS (
        SELECT *
        FROM unnest(
          ${orderedArrayLiteral(h1Values)}::bigint[],
          ${orderedArrayLiteral(h2Values)}::bigint[]
        )
      )
      SELECT
        s.id::text AS id,
        s."monthKey",
        s."objectKey",
        s."byteSize"::int AS "byteSize",
        s."minStart",
        s."maxStart"
      FROM "HealthArchiveSegment" s
      WHERE s."streamId" = ${streamId}
        AND s."erasedAt" IS NULL
        AND s."supersededAt" IS NULL
        AND (
          s."uuidBloom" IS NULL
          OR octet_length(s."uuidBloom") = 0
          OR EXISTS (
            SELECT 1
            FROM probes p
            WHERE get_bit(s."uuidBloom", ((p.h1 + 0 * p.h2) % (octet_length(s."uuidBloom")::bigint * 8))::int) = 1
              AND get_bit(s."uuidBloom", ((p.h1 + 1 * p.h2) % (octet_length(s."uuidBloom")::bigint * 8))::int) = 1
              AND get_bit(s."uuidBloom", ((p.h1 + 2 * p.h2) % (octet_length(s."uuidBloom")::bigint * 8))::int) = 1
              AND get_bit(s."uuidBloom", ((p.h1 + 3 * p.h2) % (octet_length(s."uuidBloom")::bigint * 8))::int) = 1
              AND get_bit(s."uuidBloom", ((p.h1 + 4 * p.h2) % (octet_length(s."uuidBloom")::bigint * 8))::int) = 1
              AND get_bit(s."uuidBloom", ((p.h1 + 5 * p.h2) % (octet_length(s."uuidBloom")::bigint * 8))::int) = 1
              AND get_bit(s."uuidBloom", ((p.h1 + 6 * p.h2) % (octet_length(s."uuidBloom")::bigint * 8))::int) = 1
              AND get_bit(s."uuidBloom", ((p.h1 + 7 * p.h2) % (octet_length(s."uuidBloom")::bigint * 8))::int) = 1
              AND get_bit(s."uuidBloom", ((p.h1 + 8 * p.h2) % (octet_length(s."uuidBloom")::bigint * 8))::int) = 1
              AND get_bit(s."uuidBloom", ((p.h1 + 9 * p.h2) % (octet_length(s."uuidBloom")::bigint * 8))::int) = 1
              AND get_bit(s."uuidBloom", ((p.h1 + 10 * p.h2) % (octet_length(s."uuidBloom")::bigint * 8))::int) = 1
              AND get_bit(s."uuidBloom", ((p.h1 + 11 * p.h2) % (octet_length(s."uuidBloom")::bigint * 8))::int) = 1
              AND get_bit(s."uuidBloom", ((p.h1 + 12 * p.h2) % (octet_length(s."uuidBloom")::bigint * 8))::int) = 1
              AND get_bit(s."uuidBloom", ((p.h1 + 13 * p.h2) % (octet_length(s."uuidBloom")::bigint * 8))::int) = 1
              AND get_bit(s."uuidBloom", ((p.h1 + 14 * p.h2) % (octet_length(s."uuidBloom")::bigint * 8))::int) = 1
              AND get_bit(s."uuidBloom", ((p.h1 + 15 * p.h2) % (octet_length(s."uuidBloom")::bigint * 8))::int) = 1
              AND get_bit(s."uuidBloom", ((p.h1 + 16 * p.h2) % (octet_length(s."uuidBloom")::bigint * 8))::int) = 1
              AND get_bit(s."uuidBloom", ((p.h1 + 17 * p.h2) % (octet_length(s."uuidBloom")::bigint * 8))::int) = 1
              AND get_bit(s."uuidBloom", ((p.h1 + 18 * p.h2) % (octet_length(s."uuidBloom")::bigint * 8))::int) = 1
              AND get_bit(s."uuidBloom", ((p.h1 + 19 * p.h2) % (octet_length(s."uuidBloom")::bigint * 8))::int) = 1
              AND get_bit(s."uuidBloom", ((p.h1 + 20 * p.h2) % (octet_length(s."uuidBloom")::bigint * 8))::int) = 1
              AND get_bit(s."uuidBloom", ((p.h1 + 21 * p.h2) % (octet_length(s."uuidBloom")::bigint * 8))::int) = 1
          )
        )
      ORDER BY s."monthKey" DESC
    `);
    for (const row of res.rows) {
      if (matchedById.has(row.id)) continue;
      matchedById.set(row.id, {
        id: row.id,
        monthKey: row.monthKey,
        objectKey: row.objectKey,
        byteSize: Number(row.byteSize),
        minStart:
          row.minStart instanceof Date
            ? row.minStart
            : new Date(`${String(row.minStart).replace(" ", "T")}Z`),
        maxStart:
          row.maxStart instanceof Date
            ? row.maxStart
            : new Date(`${String(row.maxStart).replace(" ", "T")}Z`),
      });
    }
  }

  return [...matchedById.values()].sort((a, b) =>
    a.monthKey === b.monthKey ? 0 : a.monthKey > b.monthKey ? -1 : 1,
  );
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
 * Stream-merge two pre-sorted (`start DESC, uuid DESC`) async sample iterators
 * directly into a gzipped NDJSON segment in bounded chunks (`ENCODE_RECORD_CHUNK_SIZE`),
 * computing exact extrema, SHA-256, and a pre-sized UUID Bloom filter on the fly
 * without ever materializing all samples in memory.
 */
interface StreamMergedUploadResult {
  byteSize: number;
  sha256: string;
  sampleCount: number;
  minStart: Date | null;
  maxStart: Date | null;
  minEnd: Date | null;
  maxEnd: Date | null;
  uuidBloom: Uint8Array;
  usedMultipart: boolean;
}

function concatChunks(
  chunks: readonly Uint8Array[],
  totalLength: number,
): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(totalLength));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Streaming 2-way merge directly into `CompressionStream("gzip")` and bounded
 * R2 upload (`bucket.put` when compressed output <= `multipartPartBytes`, or
 * streaming R2 multipart upload flushing fixed-size parts so peak compressed
 * buffer RAM stays <= `multipartPartBytes` regardless of month size).
 */
export async function streamMergeAndUploadHealthArchiveSegment(
  primary: AsyncIterable<ArchivedHealthSample>,
  secondary: AsyncIterable<ArchivedHealthSample> | null,
  expectedSampleCount: number,
  target: {
    bucket: R2Bucket;
    objectKey: string;
    streamId: number;
    monthKey: string;
    generation: number;
    onBeforeR2Write: () => Promise<void>;
    multipartPartBytes?: number;
  },
): Promise<StreamMergedUploadResult> {
  const uuidBloom = createUuidBloomFilter(Math.max(1, expectedSampleCount));
  const primaryIt = primary[Symbol.asyncIterator]();
  const secondaryIt = secondary ? secondary[Symbol.asyncIterator]() : null;
  const partBytes = Math.max(
    64 * 1024,
    target.multipartPartBytes ?? R2_MULTIPART_PART_BYTES,
  );

  let writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  let consumePromise: Promise<void> | null = null;
  let multipartUpload: R2MultipartUpload | null = null;
  let r2WriteStarted = false;
  const uploadedParts: R2UploadedPart[] = [];
  let nextPartNumber = 1;
  const encoder = new TextEncoder();
  const sha256Hash = createHash("sha256");

  let sampleCount = 0;
  let byteSize = 0;
  let minStartMs = Number.POSITIVE_INFINITY;
  let maxStartMs = Number.NEGATIVE_INFINITY;
  let minEndMs = Number.POSITIVE_INFINITY;
  let maxEndMs = Number.NEGATIVE_INFINITY;
  let chunk = "";
  let chunkCount = 0;

  let stagedChunks: Uint8Array[] = [];
  let stagedBytes = 0;

  const ensureR2WriteStarted = async () => {
    if (r2WriteStarted) return;
    r2WriteStarted = true;
    await target.onBeforeR2Write();
  };

  const flushMultipartParts = async (flushFinal: boolean) => {
    const ensureMultipartUpload = async () => {
      if (!multipartUpload) {
        await ensureR2WriteStarted();
        multipartUpload = await target.bucket.createMultipartUpload(
          target.objectKey,
          {
            httpMetadata: {
              contentType: "application/x-ndjson",
              contentEncoding: "gzip",
            },
            customMetadata: {
              streamId: String(target.streamId),
              monthKey: target.monthKey,
              generation: String(target.generation),
            },
          },
        );
      }
      return multipartUpload;
    };

    while (stagedBytes >= partBytes) {
      const upload = await ensureMultipartUpload();
      const combined = concatChunks(stagedChunks, stagedBytes);
      const partPayload = combined.subarray(0, partBytes);
      const remainder = combined.subarray(partBytes);
      const uploaded = await upload.uploadPart(nextPartNumber++, partPayload);
      uploadedParts.push(uploaded);
      if (remainder.byteLength > 0) {
        const remCopy = new Uint8Array(new ArrayBuffer(remainder.byteLength));
        remCopy.set(remainder);
        stagedChunks = [remCopy];
        stagedBytes = remCopy.byteLength;
      } else {
        stagedChunks = [];
        stagedBytes = 0;
      }
    }

    if (flushFinal && stagedBytes > 0) {
      const upload = await ensureMultipartUpload();
      const finalPayload = concatChunks(stagedChunks, stagedBytes);
      const uploaded = await upload.uploadPart(nextPartNumber++, finalPayload);
      uploadedParts.push(uploaded);
      stagedChunks = [];
      stagedBytes = 0;
    }
  };

  try {
    let pNext = await primaryIt.next();
    let sNext = secondaryIt
      ? await secondaryIt.next()
      : ({ done: true, value: undefined } as const);

    if (pNext.done && sNext.done) {
      return {
        byteSize: 0,
        sha256: "",
        sampleCount: 0,
        minStart: null,
        maxStart: null,
        minEnd: null,
        maxEnd: null,
        uuidBloom,
        usedMultipart: false,
      };
    }

    const compression = new CompressionStream(
      "gzip",
    ) as unknown as TransformStream<Uint8Array, Uint8Array>;
    writer = compression.writable.getWriter();
    const activeWriter = writer;
    const activeReader = compression.readable.getReader();
    const consumerState: { error: Error | null } = { error: null };

    consumePromise = (async () => {
      try {
        while (true) {
          const { done, value } = await activeReader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          byteSize += value.byteLength;
          sha256Hash.update(value);
          stagedChunks.push(value);
          stagedBytes += value.byteLength;
          if (stagedBytes >= partBytes) {
            await flushMultipartParts(false);
          }
        }
      } catch (err) {
        consumerState.error =
          err instanceof Error ? err : new Error(String(err));
        // Cancel the readable side immediately so backpressure unblocks any
        // in-flight `writer.write(...)` instead of hanging on a full buffer.
        await activeReader.cancel(err).catch(() => {
          // SILENT: best-effort stream cancel before rethrowing consumer error.
        });
        throw err;
      } finally {
        activeReader.releaseLock();
      }
    })();

    const producePromise = (async () => {
      try {
        while (!pNext.done || !sNext.done) {
          if (consumerState.error !== null) throw consumerState.error;
          let sample: ArchivedHealthSample;
          if (pNext.done) {
            sample = sNext.value;
            sNext = await secondaryIt!.next();
          } else if (sNext.done) {
            sample = pNext.value;
            pNext = await primaryIt.next();
          } else {
            const cmp = compareSamplesDesc(pNext.value, sNext.value);
            if (cmp < 0) {
              sample = pNext.value;
              pNext = await primaryIt.next();
            } else if (cmp > 0) {
              sample = sNext.value;
              sNext = await secondaryIt!.next();
            } else {
              // Identical (start, uuid): primary (hot) wins over secondary (cold).
              sample = pNext.value;
              pNext = await primaryIt.next();
              sNext = await secondaryIt!.next();
            }
          }

          sampleCount++;
          const sMs = Date.parse(sample.start);
          const eMs = Date.parse(sample.end);
          if (sMs < minStartMs) minStartMs = sMs;
          if (sMs > maxStartMs) maxStartMs = sMs;
          if (eMs < minEndMs) minEndMs = eMs;
          if (eMs > maxEndMs) maxEndMs = eMs;
          addUuidToBloomFilter(uuidBloom, sample.uuid);

          chunk += `${JSON.stringify(sample)}\n`;
          chunkCount++;
          if (chunkCount >= ENCODE_RECORD_CHUNK_SIZE) {
            await activeWriter.write(encoder.encode(chunk));
            chunk = "";
            chunkCount = 0;
          }
        }

        if (consumerState.error !== null) throw consumerState.error;
        if (chunkCount > 0) {
          await activeWriter.write(encoder.encode(chunk));
          chunk = "";
          chunkCount = 0;
        }
        await activeWriter.close();
      } catch (err) {
        // Abort writable immediately so `consumePromise` unblocks instead of
        // waiting on `activeReader.read()` inside `Promise.allSettled`.
        await activeWriter.abort(err).catch(() => {
          // SILENT: best-effort writer abort before rethrowing producer error.
        });
        throw err;
      }
    })();

    // Await producer and consumer concurrently so neither can leave an
    // unhandled rejection when the other aborts early.
    const [produceOutcome, consumeOutcome] = await Promise.allSettled([
      producePromise,
      consumePromise,
    ]);
    if (consumeOutcome.status === "rejected") {
      throw consumeOutcome.reason;
    }
    if (produceOutcome.status === "rejected") {
      throw produceOutcome.reason;
    }

    const sha256 = sha256Hash.digest("hex");
    const activeMultipart = multipartUpload as R2MultipartUpload | null;
    if (activeMultipart) {
      await flushMultipartParts(true);
      await activeMultipart.complete(uploadedParts);
    } else {
      await ensureR2WriteStarted();
      const singlePayload = concatChunks(stagedChunks, stagedBytes);
      stagedChunks = [];
      stagedBytes = 0;
      await target.bucket.put(target.objectKey, singlePayload, {
        httpMetadata: {
          contentType: "application/x-ndjson",
          contentEncoding: "gzip",
        },
        customMetadata: {
          sha256,
          streamId: String(target.streamId),
          monthKey: target.monthKey,
          generation: String(target.generation),
          sampleCount: String(sampleCount),
        },
      });
    }

    return {
      byteSize,
      sha256,
      sampleCount,
      minStart: new Date(minStartMs),
      maxStart: new Date(maxStartMs),
      minEnd: new Date(minEndMs),
      maxEnd: new Date(maxEndMs),
      uuidBloom,
      usedMultipart: multipartUpload !== null,
    };
  } catch (error) {
    if (writer) {
      await writer.abort(error).catch(() => {
        // SILENT: best-effort stream writer abort before rethrowing original error.
      });
    }
    if (consumePromise) {
      await consumePromise.catch(() => {
        // SILENT: prevent unhandled rejection after aborting compression stream.
      });
    }
    const abortableMultipart = multipartUpload as R2MultipartUpload | null;
    if (abortableMultipart) {
      await abortableMultipart.abort().catch(() => {
        // SILENT: best-effort multipart upload abort; durable reservation remains in Postgres.
      });
    }
    throw error;
  } finally {
    await primaryIt.return?.().catch(() => {
      // SILENT: best-effort iterator cleanup.
    });
    await secondaryIt?.return?.().catch(() => {
      // SILENT: best-effort iterator cleanup.
    });
  }
}

/**
 * Stream-encode normalized health samples into an immutable gzipped NDJSON
 * segment using Web Standard `CompressionStream("gzip")` in 500-record chunks
 * without materializing a single giant uncompressed NDJSON string.
 */
export async function encodeHealthArchiveSegment(
  records: readonly ArchivedHealthSample[],
): Promise<EncodedHealthArchiveSegment> {
  const sorted = [...records].sort(compareSamplesDesc);
  const compression = new CompressionStream(
    "gzip",
  ) as unknown as TransformStream<Uint8Array, Uint8Array>;
  const encoder = new TextEncoder();
  const writer = compression.writable.getWriter();

  const writePromise = (async () => {
    try {
      for (let i = 0; i < sorted.length; i += ENCODE_RECORD_CHUNK_SIZE) {
        const end = Math.min(i + ENCODE_RECORD_CHUNK_SIZE, sorted.length);
        let chunk = "";
        for (let j = i; j < end; j++) {
          chunk += `${JSON.stringify(sorted[j])}\n`;
        }
        await writer.write(encoder.encode(chunk));
      }
      await writer.close();
    } catch (error) {
      await writer.abort(error).catch(() => {
        // SILENT: best-effort stream writer abort before rethrowing original error.
      });
      throw error;
    }
  })();

  const readPromise = new Response(compression.readable).arrayBuffer();
  const [, buffer] = await Promise.all([writePromise, readPromise]);
  const gzipped = new Uint8Array(buffer);
  const sha256 = await sha256Hex(gzipped);
  return {
    bytes: gzipped,
    byteSize: gzipped.byteLength,
    sha256,
    sampleCount: sorted.length,
  };
}

function isReadableStream(
  value: ReadableStream<Uint8Array> | Uint8Array | ArrayBuffer,
): value is ReadableStream<Uint8Array> {
  return (
    typeof value === "object" &&
    value !== null &&
    "getReader" in value &&
    typeof value.getReader === "function"
  );
}

/**
 * Stream-decompress a gzipped NDJSON segment and incrementally split/validate
 * lines without holding the full uncompressed NDJSON text in memory.
 */
async function streamDecodeHealthArchiveSegment(
  source: ReadableStream<Uint8Array> | Uint8Array | ArrayBuffer,
  onRecord: (record: ArchivedHealthSample) => void,
): Promise<void> {
  const decompression = new DecompressionStream(
    "gzip",
  ) as unknown as TransformStream<Uint8Array, Uint8Array>;

  let readable: ReadableStream<Uint8Array>;
  let writePromise: Promise<void> | null = null;
  if (isReadableStream(source)) {
    readable = source.pipeThrough(decompression);
  } else {
    const view = source instanceof Uint8Array ? source : new Uint8Array(source);
    const writer = decompression.writable.getWriter();
    writePromise = (async () => {
      try {
        for (
          let offset = 0;
          offset < view.byteLength;
          offset += DECODE_INPUT_CHUNK_BYTES
        ) {
          const end = Math.min(
            offset + DECODE_INPUT_CHUNK_BYTES,
            view.byteLength,
          );
          await writer.write(view.subarray(offset, end));
        }
        await writer.close();
      } catch (error) {
        await writer.abort(error).catch(() => {
          // SILENT: best-effort stream writer abort before rethrowing original error.
        });
        throw error;
      }
    })();
    readable = decompression.readable;
  }

  const reader = readable.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let carry = "";

  const processLines = (chunkText: string) => {
    let startIdx = 0;
    while (true) {
      const nlIdx = chunkText.indexOf("\n", startIdx);
      if (nlIdx === -1) {
        carry += chunkText.slice(startIdx);
        return;
      }
      const line =
        startIdx === 0 && carry.length > 0
          ? carry + chunkText.slice(0, nlIdx)
          : chunkText.slice(startIdx, nlIdx);
      carry = "";
      if (line.length > 0) {
        onRecord(archivedHealthSampleSchema.parse(JSON.parse(line)));
      }
      startIdx = nlIdx + 1;
    }
  };

  const readPromise = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          processLines(decoder.decode(value, { stream: true }));
        }
      }
      const tail = decoder.decode();
      if (tail.length > 0) processLines(tail);
      if (carry.length > 0) {
        onRecord(archivedHealthSampleSchema.parse(JSON.parse(carry)));
        carry = "";
      }
    } finally {
      reader.releaseLock();
    }
  })();

  if (writePromise) {
    await Promise.all([writePromise, readPromise]);
  } else {
    await readPromise;
  }
}

/**
 * Decode and schema-validate a gzipped NDJSON segment using streaming
 * `DecompressionStream("gzip")` + incremental NDJSON line splitting.
 */
export async function decodeHealthArchiveSegment(
  source: ReadableStream<Uint8Array> | Uint8Array | ArrayBuffer,
): Promise<ArchivedHealthSample[]> {
  const records: ArchivedHealthSample[] = [];
  await streamDecodeHealthArchiveSegment(source, (record) => {
    records.push(record);
  });
  return records;
}

export async function streamArchiveSegmentRecords(
  bucket: R2Bucket,
  objectKey: string,
  onRecord: (record: ArchivedHealthSample) => void,
): Promise<boolean> {
  const obj = await bucket.get(objectKey);
  if (!obj) return false;
  if (obj.body) {
    await streamDecodeHealthArchiveSegment(
      obj.body as unknown as ReadableStream<Uint8Array>,
      onRecord,
    );
  } else {
    await streamDecodeHealthArchiveSegment(await obj.arrayBuffer(), onRecord);
  }
  return true;
}

async function* iterateArchiveSegmentRecordBatches(
  bucket: R2Bucket,
  objectKey: string,
  batchSize: number = UUID_QUERY_CHUNK_SIZE,
  options: { throwIfMissing?: boolean } = {},
): AsyncGenerator<ArchivedHealthSample[], void, void> {
  const obj = await bucket.get(objectKey);
  if (!obj) {
    if (options.throwIfMissing) {
      throw new Error(`R2 object ${objectKey} is missing.`);
    }
    return;
  }

  const decompression = new DecompressionStream(
    "gzip",
  ) as unknown as TransformStream<Uint8Array, Uint8Array>;

  let readable: ReadableStream<Uint8Array>;
  let writePromise: Promise<void> | null = null;
  if (
    obj.body &&
    isReadableStream(obj.body as unknown as ReadableStream<Uint8Array>)
  ) {
    readable = (obj.body as unknown as ReadableStream<Uint8Array>).pipeThrough(
      decompression,
    );
  } else {
    const view = new Uint8Array(await obj.arrayBuffer());
    const writer = decompression.writable.getWriter();
    writePromise = (async () => {
      try {
        for (
          let offset = 0;
          offset < view.byteLength;
          offset += DECODE_INPUT_CHUNK_BYTES
        ) {
          const end = Math.min(
            offset + DECODE_INPUT_CHUNK_BYTES,
            view.byteLength,
          );
          await writer.write(view.subarray(offset, end));
        }
        await writer.close();
      } catch (error) {
        await writer.abort(error).catch(() => {
          // SILENT: best-effort stream writer abort before rethrowing original error.
        });
        throw error;
      }
    })();
    readable = decompression.readable;
  }

  const reader = readable.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let carry = "";
  let batch: ArchivedHealthSample[] = [];
  let finishedReading = false;

  const parseChunkLines = (
    chunkText: string,
    ready: ArchivedHealthSample[][],
  ) => {
    let startIdx = 0;
    while (true) {
      const nlIdx = chunkText.indexOf("\n", startIdx);
      if (nlIdx === -1) {
        carry += chunkText.slice(startIdx);
        return;
      }
      const line =
        startIdx === 0 && carry.length > 0
          ? carry + chunkText.slice(0, nlIdx)
          : chunkText.slice(startIdx, nlIdx);
      carry = "";
      if (line.length > 0) {
        batch.push(archivedHealthSampleSchema.parse(JSON.parse(line)));
        if (batch.length >= batchSize) {
          ready.push(batch);
          batch = [];
        }
      }
      startIdx = nlIdx + 1;
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        finishedReading = true;
        break;
      }
      if (value && value.byteLength > 0) {
        const ready: ArchivedHealthSample[][] = [];
        parseChunkLines(decoder.decode(value, { stream: true }), ready);
        for (const fullBatch of ready) yield fullBatch;
      }
    }
    const tail = decoder.decode();
    if (tail.length > 0) {
      const ready: ArchivedHealthSample[][] = [];
      parseChunkLines(tail, ready);
      for (const fullBatch of ready) yield fullBatch;
    }
    if (carry.length > 0) {
      batch.push(archivedHealthSampleSchema.parse(JSON.parse(carry)));
      carry = "";
    }
    if (batch.length > 0) {
      yield batch;
    }
    if (writePromise) {
      await writePromise;
    }
  } finally {
    if (!finishedReading) {
      await reader.cancel().catch(() => {
        // SILENT: best-effort stream reader cancellation on early termination.
      });
    }
    reader.releaseLock();
    if (writePromise && !finishedReading) {
      await writePromise.catch(() => {
        // SILENT: prevent unhandled rejection after cancelling reader.
      });
    }
  }
}

export async function readArchiveSegmentRecords(
  bucket: R2Bucket,
  objectKey: string,
): Promise<ArchivedHealthSample[] | null> {
  const records: ArchivedHealthSample[] = [];
  const found = await streamArchiveSegmentRecords(bucket, objectKey, (rec) => {
    records.push(rec);
  });
  return found ? records : null;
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
  isSortedDesc: boolean;
}

export async function verifyArchiveObject(
  bucket: R2Bucket,
  expected: ExpectedSegmentManifest,
  options: { collectRecords?: boolean } = {},
): Promise<VerifiedSegmentPayload> {
  const collectRecords = options.collectRecords ?? false;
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
      isSortedDesc: true,
    };
  }
  const records: ArchivedHealthSample[] = [];
  let actualByteSize = 0;
  let actualSha256: string;
  let sampleCount = 0;
  let minStartMs = Number.POSITIVE_INFINITY;
  let maxStartMs = Number.NEGATIVE_INFINITY;
  let minEndMs = Number.POSITIVE_INFINITY;
  let maxEndMs = Number.NEGATIVE_INFINITY;
  let isSortedDesc = true;
  let prevStart: string | null = null;
  let prevUuid: string | null = null;

  const sha256Hash = createHash("sha256");
  const sourceStream: ReadableStream<Uint8Array> = obj.body
    ? (obj.body as unknown as ReadableStream<Uint8Array>)
    : new Response(await obj.arrayBuffer()).body!;
  const meteredStream = sourceStream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        actualByteSize += chunk.byteLength;
        sha256Hash.update(chunk);
        controller.enqueue(chunk);
      },
    }),
  );

  try {
    await streamDecodeHealthArchiveSegment(meteredStream, (record) => {
      sampleCount++;
      const normalizedUuid = record.uuid.toLowerCase();
      if (
        isSortedDesc &&
        prevStart !== null &&
        prevUuid !== null &&
        compareSamplesDesc(
          { start: prevStart, uuid: prevUuid },
          { start: record.start, uuid: normalizedUuid },
        ) > 0
      ) {
        isSortedDesc = false;
      }
      prevStart = record.start;
      prevUuid = normalizedUuid;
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
      if (collectRecords) {
        records.push(record);
      }
    });
    actualSha256 = sha256Hash.digest("hex");
  } catch (error) {
    actualSha256 = sha256Hash.digest("hex");
    if (actualByteSize !== expected.byteSize) {
      errors.push(
        `Byte size mismatch: expected ${expected.byteSize}, got ${actualByteSize}.`,
      );
    }
    if (actualSha256 !== expected.sha256) {
      errors.push(
        `SHA-256 mismatch: expected ${expected.sha256}, got ${actualSha256}.`,
      );
    }
    errors.push(
      `Failed to decode gzipped NDJSON segment: ${error instanceof Error ? error.message : String(error)}`,
    );
    return {
      verification: {
        ok: false,
        segmentId: expected.segmentId,
        objectKey: expected.objectKey,
        byteSize: actualByteSize,
        sha256: actualSha256,
        sampleCount: 0,
        errors,
      },
      records: [],
      isSortedDesc: false,
    };
  }

  if (actualByteSize !== expected.byteSize) {
    errors.push(
      `Byte size mismatch: expected ${expected.byteSize}, got ${actualByteSize}.`,
    );
  }
  if (actualSha256 !== expected.sha256) {
    errors.push(
      `SHA-256 mismatch: expected ${expected.sha256}, got ${actualSha256}.`,
    );
  }

  if (sampleCount !== expected.sampleCount) {
    errors.push(
      `Sample count mismatch: expected ${expected.sampleCount}, got ${sampleCount}.`,
    );
  }

  if (sampleCount > 0) {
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
      byteSize: actualByteSize,
      sha256: actualSha256,
      sampleCount,
      errors,
    },
    records,
    isSortedDesc,
  };
}

/**
 * Recompute authoritative `(earliest, latest)` coverage bounds for a stream.
 * - Fast path (zero tombstones AND zero hot rows overlapping any live segment's
 *   UTC month, or no bucket): manifest `minStart`/`maxStart` filtered by
 *   `minValid` combined with hot `HealthReading` bounds (zero R2 reads).
 * - Slow path: walks live segments ascending for the earliest unmasked sample
 *   `>= minValid` and descending for the latest unmasked sample `>= minValid`,
 *   filtering out BOTH tombstoned/moved UUIDs AND hot-overridden UUIDs,
 *   stopping as soon as each bound is resolved.
 */
export async function recomputeCoverageBounds(
  db: Database,
  streamId: number,
  type: string,
  bucket: R2Bucket | undefined,
): Promise<{ earliest: Date | null; latest: Date | null }> {
  const client = getDb(db);
  const minValid =
    type === ACTIVITY_SUMMARY ? ACTIVITY_SUMMARY_MIN_DATE : undefined;
  const readingBound = (order: typeof asc) =>
    client
      .select({ start: healthReading.start })
      .from(healthReading)
      .where(
        and(
          eq(healthReading.streamId, streamId),
          isNotNull(healthReading.start),
          minValid ? gte(healthReading.start, minValid) : undefined,
        ),
      )
      .orderBy(order(healthReading.start))
      .limit(1);

  const [[hotMin], [hotMax], [hasTombstone], [coldSummary]] = await Promise.all(
    [
      readingBound(asc),
      readingBound(desc),
      client
        .select({ uuid: healthReadingTombstone.uuid })
        .from(healthReadingTombstone)
        .where(eq(healthReadingTombstone.streamId, streamId))
        .limit(1),
      client
        .select({
          earliest: min(healthArchiveSegment.minStart),
          latest: max(healthArchiveSegment.maxStart),
          latestMonthKey: max(healthArchiveSegment.monthKey),
        })
        .from(healthArchiveSegment)
        .where(
          and(
            eq(healthArchiveSegment.streamId, streamId),
            isNull(healthArchiveSegment.erasedAt),
            isNull(healthArchiveSegment.supersededAt),
            minValid ? gte(healthArchiveSegment.maxStart, minValid) : undefined,
          ),
        ),
    ],
  );

  const hotMinDate = hotMin?.start ?? null;
  const hotMaxDate = hotMax?.start ?? null;

  if (!coldSummary?.latestMonthKey) {
    return {
      earliest: hotMinDate,
      latest: hotMaxDate,
    };
  }

  const latestSegNextMonthStart = monthKeyBounds(
    coldSummary.latestMonthKey,
  ).nextMonthStart;
  const hasHotOverlap =
    hotMinDate !== null && hotMinDate < latestSegNextMonthStart;

  if (!hasTombstone && !hasHotOverlap) {
    const minExtrema = computeDateExtrema(
      [hotMinDate, coldSummary.earliest].filter((d): d is Date => d !== null),
      minValid,
    );
    const maxExtrema = computeDateExtrema(
      [hotMaxDate, coldSummary.latest].filter((d): d is Date => d !== null),
      minValid,
    );
    return {
      earliest: minExtrema.min,
      latest: maxExtrema.max,
    };
  }

  if (!bucket) {
    throw new Error(
      `ARCHIVE_BUCKET is required to recompute masked health coverage bounds for stream ${streamId}.`,
    );
  }

  const liveSegments = await client
    .select({
      id: healthArchiveSegment.id,
      monthKey: healthArchiveSegment.monthKey,
      objectKey: healthArchiveSegment.objectKey,
      minStart: healthArchiveSegment.minStart,
      maxStart: healthArchiveSegment.maxStart,
    })
    .from(healthArchiveSegment)
    .where(
      and(
        eq(healthArchiveSegment.streamId, streamId),
        isNull(healthArchiveSegment.erasedAt),
        isNull(healthArchiveSegment.supersededAt),
        minValid ? gte(healthArchiveSegment.maxStart, minValid) : undefined,
      ),
    )
    .orderBy(asc(healthArchiveSegment.minStart));

  const segmentExtremaCache = new Map<
    string,
    { min: Date | null; max: Date | null }
  >();
  const minValidMs = minValid?.getTime();

  const loadUnmaskedSegmentExtrema = async (
    seg: (typeof liveSegments)[number],
  ): Promise<{ min: Date | null; max: Date | null }> => {
    const cached = segmentExtremaCache.get(seg.id);
    if (cached) return cached;

    let segMinMs = Number.POSITIVE_INFINITY;
    let segMaxMs = Number.NEGATIVE_INFINITY;

    for await (const batch of iterateArchiveSegmentRecordBatches(
      bucket,
      seg.objectKey,
      UUID_QUERY_CHUNK_SIZE,
      { throwIfMissing: true },
    )) {
      const batchUuids = [...new Set(batch.map((r) => r.uuid.toLowerCase()))];
      const [hotRows, tombstoneRows] = await Promise.all([
        client
          .select({ uuid: healthReading.uuid })
          .from(healthReading)
          .where(
            and(
              eq(healthReading.streamId, streamId),
              inArray(healthReading.uuid, batchUuids),
            ),
          ),
        client
          .select({
            uuid: healthReadingTombstone.uuid,
            activeMonthKey: healthReadingTombstone.activeMonthKey,
          })
          .from(healthReadingTombstone)
          .where(
            and(
              eq(healthReadingTombstone.streamId, streamId),
              inArray(healthReadingTombstone.uuid, batchUuids),
            ),
          ),
      ]);
      const hotSet = new Set(hotRows.map((row) => row.uuid.toLowerCase()));
      const tombstoneByUuid = new Map<string, string | null>();
      for (const row of tombstoneRows) {
        tombstoneByUuid.set(row.uuid.toLowerCase(), row.activeMonthKey);
      }

      for (const rec of batch) {
        const uuid = rec.uuid.toLowerCase();
        if (hotSet.has(uuid)) continue;
        if (tombstoneByUuid.has(uuid)) {
          const activeMonth = tombstoneByUuid.get(uuid);
          if (activeMonth === null || activeMonth !== seg.monthKey) continue;
        }
        const ms = Date.parse(rec.start);
        if (!Number.isFinite(ms)) continue;
        if (minValidMs !== undefined && ms < minValidMs) continue;
        if (ms < segMinMs) segMinMs = ms;
        if (ms > segMaxMs) segMaxMs = ms;
      }
    }

    const result = {
      min: Number.isFinite(segMinMs) ? new Date(segMinMs) : null,
      max: Number.isFinite(segMaxMs) ? new Date(segMaxMs) : null,
    };
    segmentExtremaCache.set(seg.id, result);
    return result;
  };

  let coldEarliest: Date | null = null;
  for (const seg of liveSegments) {
    if (hotMinDate && seg.minStart >= hotMinDate) break;
    const extrema = await loadUnmaskedSegmentExtrema(seg);
    if (extrema.min) {
      coldEarliest = extrema.min;
      break;
    }
  }

  const segmentsDesc = [...liveSegments].sort(
    (a, b) => b.maxStart.getTime() - a.maxStart.getTime(),
  );
  let coldLatest: Date | null = null;
  for (const seg of segmentsDesc) {
    if (hotMaxDate && seg.maxStart <= hotMaxDate) break;
    const extrema = await loadUnmaskedSegmentExtrema(seg);
    if (extrema.max) {
      coldLatest = extrema.max;
      break;
    }
  }

  const minExtrema = computeDateExtrema(
    [hotMinDate, coldEarliest].filter((d): d is Date => d !== null),
    minValid,
  );
  const maxExtrema = computeDateExtrema(
    [hotMaxDate, coldLatest].filter((d): d is Date => d !== null),
    minValid,
  );
  return {
    earliest: minExtrema.min,
    latest: maxExtrema.max,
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
  const { verification } = await verifyArchiveObject(
    bucket,
    {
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
    },
    { collectRecords: false },
  );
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
      INSERT INTO "HealthReadingTombstone" ("streamId", uuid, "activeMonthKey", "updatedAt", "reconciledAt")
      SELECT r."streamId", r.uuid, NULL, now(), now()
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
        INSERT INTO "HealthReadingTombstone" ("streamId", uuid, "activeMonthKey", "updatedAt", "reconciledAt")
        SELECT b."streamId", b.uuid, NULL, now(), now()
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

async function pruneMonthHotRowsInBatches(
  txClient: ReturnType<typeof getDb>,
  streamId: number,
  monthKey: string,
  monthStart: Date,
  nextMonthStart: Date,
  onlyTombstoned: boolean,
): Promise<{ prunedReadings: number; prunedParts: number }> {
  let prunedReadings = 0;
  let prunedParts = 0;
  const tombstoneFilter = onlyTombstoned
    ? sql`EXISTS (
        SELECT 1
        FROM "HealthReadingTombstone" t
        WHERE t."streamId" = r."streamId"
          AND t.uuid = r.uuid
          AND t."activeMonthKey" IS NULL
      )`
    : sql`NOT EXISTS (
        SELECT 1
        FROM "HealthReadingTombstone" t
        WHERE t."streamId" = r."streamId"
          AND t.uuid = r.uuid
          AND t."activeMonthKey" IS NOT NULL
          AND t."activeMonthKey" <> ${monthKey}
      )`;

  while (true) {
    const res = await txClient.execute<{
      prunedReadings: number;
      prunedParts: number;
    }>(sql`
      WITH batch AS (
        SELECT r.uuid
        FROM "HealthReading" r
        WHERE r."streamId" = ${streamId}
          AND r.start IS NOT NULL
          AND r."end" IS NOT NULL
          AND r.start >= ${monthStart}
          AND r.start < ${nextMonthStart}
          AND (
            ${onlyTombstoned}
            OR EXISTS (
              SELECT 1
              FROM "HealthOrigin" o
              WHERE o.id = r."originId"
            )
          )
          AND ${tombstoneFilter}
        LIMIT ${UUID_QUERY_CHUNK_SIZE}
      ),
      deleted_parts AS (
        DELETE FROM "HealthReadingPart" p
        USING batch b
        WHERE p."streamId" = ${streamId}
          AND p.uuid = b.uuid
        RETURNING p.uuid
      ),
      deleted_readings AS (
        DELETE FROM "HealthReading" r
        USING batch b
        WHERE r."streamId" = ${streamId}
          AND r.uuid = b.uuid
        RETURNING r.uuid
      )
      SELECT
        (SELECT count(*)::int FROM deleted_readings) AS "prunedReadings",
        (SELECT count(*)::int FROM deleted_parts) AS "prunedParts"
    `);
    const row = res.rows[0];
    const batchReadings = Number(row?.prunedReadings ?? 0);
    const batchParts = Number(row?.prunedParts ?? 0);
    prunedReadings += batchReadings;
    prunedParts += batchParts;
    if (batchReadings < UUID_QUERY_CHUNK_SIZE) break;
  }

  return { prunedReadings, prunedParts };
}

async function refreshInitializedCoverageBounds(
  tx: Database,
  memberId: LedgerPartyId,
  streamId: number,
  type: string,
  bucket: R2Bucket | undefined,
): Promise<void> {
  const txClient = getDb(tx);
  const [existingCov] = await txClient
    .select({
      count: healthCoverage.count,
      earliest: healthCoverage.earliest,
      latest: healthCoverage.latest,
    })
    .from(healthCoverage)
    .where(
      and(eq(healthCoverage.memberId, memberId), eq(healthCoverage.type, type)),
    )
    .limit(1);
  if (
    !existingCov ||
    (existingCov.earliest === null && existingCov.latest === null)
  ) {
    return;
  }
  const bounds =
    existingCov.count <= 0
      ? { earliest: null, latest: null }
      : await recomputeCoverageBounds(tx, streamId, type, bucket);
  await txClient
    .update(healthCoverage)
    .set({
      earliest: bounds.earliest,
      latest: bounds.latest,
    })
    .where(
      and(eq(healthCoverage.memberId, memberId), eq(healthCoverage.type, type)),
    );
}

interface LiveMonthReadingRow {
  uuid: string;
  start: Date | null;
  end: Date | null;
  value: number | null;
  originId: number | null;
  source: string | null;
  unit: string | null;
  envelope: string | null;
  parts: number;
  flags: number;
  label: string | null;
  extra: string | null;
}

async function* iterateMonthHotSamples(
  txClient: ReturnType<typeof getDb>,
  streamId: number,
  monthKey: string,
  monthStart: Date,
  nextMonthStart: Date,
  onTombstonedHotRow: () => void,
): AsyncGenerator<ArchivedHealthSample, void, void> {
  let cursorStart: Date | null = null;
  let cursorUuid: string | null = null;
  while (true) {
    const page: LiveMonthReadingRow[] = await txClient
      .select({
        uuid: healthReading.uuid,
        start: healthReading.start,
        end: healthReading.end,
        value: healthReading.value,
        originId: healthReading.originId,
        source: healthOrigin.source,
        unit: healthOrigin.unit,
        envelope: healthOrigin.envelope,
        parts: healthReading.parts,
        flags: healthReading.flags,
        label: healthReading.label,
        extra: healthReading.extra,
      })
      .from(healthReading)
      .leftJoin(healthOrigin, eq(healthOrigin.id, healthReading.originId))
      .where(
        and(
          eq(healthReading.streamId, streamId),
          isNotNull(healthReading.start),
          isNotNull(healthReading.end),
          gte(healthReading.start, monthStart),
          lt(healthReading.start, nextMonthStart),
          cursorStart !== null && cursorUuid !== null
            ? and(
                lte(healthReading.start, cursorStart),
                or(
                  lt(healthReading.start, cursorStart),
                  and(
                    eq(healthReading.start, cursorStart),
                    lt(healthReading.uuid, cursorUuid),
                  ),
                ),
              )
            : undefined,
        ),
      )
      .orderBy(desc(healthReading.start), desc(healthReading.uuid))
      .limit(HOT_STREAM_PAGE_SIZE);

    if (page.length === 0) break;

    const pageUuids = page.map((row) => row.uuid.toLowerCase());
    const multipartUuids = page
      .filter((row) => row.parts > 0)
      .map((row) => row.uuid);

    const [tombstoneRows, partRows] = await Promise.all([
      txClient
        .select({
          uuid: healthReadingTombstone.uuid,
          activeMonthKey: healthReadingTombstone.activeMonthKey,
        })
        .from(healthReadingTombstone)
        .where(
          and(
            eq(healthReadingTombstone.streamId, streamId),
            inArray(healthReadingTombstone.uuid, pageUuids),
          ),
        ),
      multipartUuids.length > 0
        ? txClient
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
            .orderBy(asc(healthReadingPart.uuid), asc(healthReadingPart.index))
        : Promise.resolve([]),
    ]);

    const tombstoneByUuid = new Map<string, string | null>();
    for (const row of tombstoneRows) {
      tombstoneByUuid.set(row.uuid.toLowerCase(), row.activeMonthKey);
    }
    const partsByUuid = new Map<string, string[]>();
    for (const partRow of partRows) {
      const key = partRow.uuid.toLowerCase();
      let list = partsByUuid.get(key);
      if (!list) {
        list = [];
        partsByUuid.set(key, list);
      }
      list.push(partRow.data);
    }

    for (const row of page) {
      const uuid = row.uuid.toLowerCase();
      if (tombstoneByUuid.has(uuid)) {
        const activeMonth = tombstoneByUuid.get(uuid);
        if (activeMonth === null || activeMonth !== monthKey) {
          if (activeMonth === null) onTombstonedHotRow();
          continue;
        }
      }
      if (
        row.originId === null ||
        row.source === null ||
        row.envelope === null
      ) {
        throw createAppError(
          "HEALTH_UPLOAD_INVALID",
          `HealthReading ${uuid} in stream ${streamId} is missing its HealthOrigin row; refusing to archive or prune unverified data.`,
        );
      }
      const partPayloads =
        row.parts > 0 ? (partsByUuid.get(uuid) ?? []) : undefined;
      if (row.parts > 0 && partPayloads?.length !== row.parts) {
        throw createAppError(
          "HEALTH_UPLOAD_INVALID",
          `Incomplete multipart sample ${uuid} in stream ${streamId}: expected ${row.parts} parts, found ${partPayloads?.length ?? 0}.`,
        );
      }
      yield {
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
      };
    }

    if (page.length < HOT_STREAM_PAGE_SIZE) break;
    const last = page[page.length - 1]!;
    cursorStart = last.start;
    cursorUuid = last.uuid;
  }
}

async function* iteratePredecessorSamples(
  txClient: ReturnType<typeof getDb>,
  bucket: R2Bucket,
  streamId: number,
  monthKey: string,
  prevLiveSegment: HealthArchiveSegmentRow,
  isSortedDesc: boolean,
): AsyncGenerator<ArchivedHealthSample, void, void> {
  const filterBatch = async (
    batch: readonly ArchivedHealthSample[],
  ): Promise<ArchivedHealthSample[]> => {
    if (batch.length === 0) return [];
    const normalized = batch.map((rec) => ({
      ...rec,
      uuid: rec.uuid.toLowerCase(),
    }));
    const batchUuids = normalized.map((rec) => rec.uuid);
    const [hotShadowed, tombstoneRows] = await Promise.all([
      txClient
        .select({ uuid: healthReading.uuid })
        .from(healthReading)
        .where(
          and(
            eq(healthReading.streamId, streamId),
            inArray(healthReading.uuid, batchUuids),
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
            eq(healthReadingTombstone.streamId, streamId),
            inArray(healthReadingTombstone.uuid, batchUuids),
          ),
        ),
    ]);
    const shadowedSet = new Set(
      hotShadowed.map((row) => row.uuid.toLowerCase()),
    );
    const tombstoneByUuid = new Map<string, string | null>();
    for (const row of tombstoneRows) {
      tombstoneByUuid.set(row.uuid.toLowerCase(), row.activeMonthKey);
    }
    const survivors: ArchivedHealthSample[] = [];
    for (const rec of normalized) {
      if (shadowedSet.has(rec.uuid)) continue;
      if (tombstoneByUuid.has(rec.uuid)) {
        const activeMonth = tombstoneByUuid.get(rec.uuid);
        if (activeMonth === null || activeMonth !== monthKey) continue;
      }
      survivors.push(rec);
    }
    return survivors;
  };

  if (!isSortedDesc) {
    throw new Error(
      `Predecessor segment ${prevLiveSegment.id} (${prevLiveSegment.objectKey}) is not in descending (start, uuid) order; refusing unbounded in-memory sort.`,
    );
  }

  for await (const batch of iterateArchiveSegmentRecordBatches(
    bucket,
    prevLiveSegment.objectKey,
    UUID_QUERY_CHUNK_SIZE,
    { throwIfMissing: true },
  )) {
    const survivors = await filterBatch(batch);
    for (const rec of survivors) yield rec;
  }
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
  input: {
    streamId: number;
    monthKey: string;
    pruneAfterArchive?: boolean;
    reservationGraceMs?: number;
  },
): Promise<ArchiveHealthStreamMonthResult | null> {
  const { streamId, monthKey, pruneAfterArchive = false } = input;
  const reservationGraceMs = Math.max(
    0,
    input.reservationGraceMs ?? PRE_UPLOAD_RESERVATION_GRACE_MS,
  );
  const { monthStart, nextMonthStart } = monthKeyBounds(monthKey);

  // Look up the stream and persist a durable cleanup reservation in
  // HealthArchiveDeletion BEFORE any bytes touch R2. If the upload,
  // verification, transaction, or process crashes mid-flight, the reserved key
  // remains discoverable by disconnectHealth(erase) and background outbox drain
  // until `reservationExpiresAt` passes.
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
  const reservationExpiresAt = new Date(Date.now() + reservationGraceMs);
  await getDb(db)
    .insert(healthArchiveDeletion)
    .values({
      objectKey,
      memberId: initialStream.memberId,
      reservationExpiresAt,
    })
    .onConflictDoNothing();

  let putStarted = false;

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

      // Recheck pending unreconciled tombstones UNDER the archival locks before
      // reading/merging any rows or touching R2 so compaction cannot discard
      // cold evidence still required by reconcilePendingHealthTombstones.
      const [pendingUnreconciled] = await txClient
        .select({ uuid: healthReadingTombstone.uuid })
        .from(healthReadingTombstone)
        .where(
          and(
            eq(healthReadingTombstone.streamId, streamId),
            isNull(healthReadingTombstone.reconciledAt),
          ),
        )
        .limit(1);
      if (pendingUnreconciled) {
        await txClient
          .delete(healthArchiveDeletion)
          .where(eq(healthArchiveDeletion.objectKey, objectKey));
        return null;
      }

      // Sync any legacy tombstones (`start IS NULL`) for this stream into
      // HealthReadingTombstone (and prune them when pruneAfterArchive is true).
      await syncHealthTombstones(tx, streamId, {
        pruneSyncedTombstones: pruneAfterArchive,
      });

      const [existingLiveSegments, hotCountRows] = await Promise.all([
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
        txClient
          .select({ n: sql<number>`count(*)::int` })
          .from(healthReading)
          .where(
            and(
              eq(healthReading.streamId, streamId),
              isNotNull(healthReading.start),
              isNotNull(healthReading.end),
              gte(healthReading.start, monthStart),
              lt(healthReading.start, nextMonthStart),
            ),
          ),
      ]);

      const prevLiveSegment = existingLiveSegments[0] ?? null;
      const hotMonthCount = Number(hotCountRows[0]?.n ?? 0);

      let prevIsSortedDesc = true;
      if (prevLiveSegment) {
        const { verification: prevVerification, isSortedDesc } =
          await verifyArchiveObject(
            bucket,
            {
              segmentId: prevLiveSegment.id,
              objectKey: prevLiveSegment.objectKey,
              byteSize: prevLiveSegment.byteSize,
              sha256: prevLiveSegment.sha256,
              sampleCount: prevLiveSegment.sampleCount,
              minStart: prevLiveSegment.minStart,
              maxStart: prevLiveSegment.maxStart,
              minEnd: prevLiveSegment.minEnd,
              maxEnd: prevLiveSegment.maxEnd,
              erasedAt: prevLiveSegment.erasedAt,
            },
            { collectRecords: false },
          );
        if (!prevVerification.ok) {
          throw new Error(
            `Predecessor segment ${prevLiveSegment.id} failed verification before compaction: ${prevVerification.errors.join("; ")}`,
          );
        }
        prevIsSortedDesc = isSortedDesc;
      }

      let hasTombstonedHotRows = false;
      const hotIterator = iterateMonthHotSamples(
        txClient,
        streamId,
        monthKey,
        monthStart,
        nextMonthStart,
        () => {
          hasTombstonedHotRows = true;
        },
      );
      const predecessorIterator = prevLiveSegment
        ? iteratePredecessorSamples(
            txClient,
            bucket,
            streamId,
            monthKey,
            prevLiveSegment,
            prevIsSortedDesc,
          )
        : null;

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

      const expectedSampleCount = Math.max(
        1,
        hotMonthCount + (prevLiveSegment?.sampleCount ?? 0),
      );
      const encoded = await streamMergeAndUploadHealthArchiveSegment(
        hotIterator,
        predecessorIterator,
        expectedSampleCount,
        {
          bucket,
          objectKey,
          streamId,
          monthKey,
          generation: committedGeneration,
          onBeforeR2Write: async () => {
            // Durably refresh reservationExpiresAt on the outer auto-committed
            // connection immediately before R2 write starts so slow pre-write
            // merge/encode work never eats into the post-write cleanup grace window.
            const refreshedReservationExpiresAt = new Date(
              Date.now() + reservationGraceMs,
            );
            const reservationDb = boundTransaction(db) ? txClient : getDb(db);
            const refreshedReservation = await reservationDb
              .update(healthArchiveDeletion)
              .set({ reservationExpiresAt: refreshedReservationExpiresAt })
              .where(eq(healthArchiveDeletion.objectKey, objectKey))
              .returning({ objectKey: healthArchiveDeletion.objectKey });
            if (refreshedReservation.length === 0) {
              throw new Error(
                `Pre-upload cleanup reservation for ${objectKey} disappeared before R2 upload.`,
              );
            }
            putStarted = true;
          },
        },
      );

      const canPrune =
        pruneAfterArchive &&
        streamRow.rollupVersion >= CURRENT_HEALTH_ROLLUP_VERSION &&
        streamRow.daysRolledUp;
      if (encoded.sampleCount === 0) {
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
        if (canPrune && hasTombstonedHotRows) {
          await pruneMonthHotRowsInBatches(
            txClient,
            streamId,
            monthKey,
            monthStart,
            nextMonthStart,
            true,
          );
        }
        if (prevLiveSegment || hasTombstonedHotRows) {
          await refreshInitializedCoverageBounds(
            tx,
            streamRow.memberId,
            streamId,
            streamRow.type,
            bucket,
          );
        }
        // Nothing was uploaded to R2; release the unused cleanup reservation.
        await txClient
          .delete(healthArchiveDeletion)
          .where(eq(healthArchiveDeletion.objectKey, objectKey));
        return null;
      }

      const minStart = encoded.minStart!;
      const maxStart = encoded.maxStart!;
      const minEnd = encoded.minEnd!;
      const maxEnd = encoded.maxEnd!;

      // Verify R2 object integrity BEFORE publishing HealthArchiveSegment or
      // pruning any hot rows (`collectRecords: false` avoids duplicating the
      // full sample array in memory). Any mismatch rolls back without mutating
      // Postgres while the pre-committed HealthArchiveDeletion reservation
      // guarantees durable cleanup until `reservationExpiresAt`.
      const { verification } = await verifyArchiveObject(
        bucket,
        {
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
        },
        { collectRecords: false },
      );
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

      // 2) Insert the new live HealthArchiveSegment with its exact UUID Bloom filter.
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
          uuidBloom: encoded.uuidBloom,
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
      //    rollup is complete on this stream, delete the exact archived (and
      //    permanently tombstoned) hot HealthReadingPart and HealthReading rows
      //    for this month in bounded batches.
      let prunedReadings = 0;
      let prunedParts = 0;
      if (canPrune && hotMonthCount > 0) {
        const pruned = await pruneMonthHotRowsInBatches(
          txClient,
          streamId,
          monthKey,
          monthStart,
          nextMonthStart,
          false,
        );
        prunedReadings = pruned.prunedReadings;
        prunedParts = pruned.prunedParts;
      }

      // 5) Recompute authoritative HealthCoverage bounds whenever earliest/latest
      //    is already initialized (preserving NULL on legacy un-backfilled rows).
      await refreshInitializedCoverageBounds(
        tx,
        streamRow.memberId,
        streamId,
        streamRow.type,
        bucket,
      );

      return {
        segment: createdSegment!,
        verification,
        prunedReadings,
        prunedParts,
      };
    });
  } catch (error) {
    if (!putStarted) {
      // No bytes ever started uploading to R2; drop the unused reservation immediately.
      await getDb(db)
        .delete(healthArchiveDeletion)
        .where(eq(healthArchiveDeletion.objectKey, objectKey))
        .catch((cleanupError) => {
          // SILENT: best-effort cleanup of unused reservation; rethrow original error below.
          log.error("Failed to remove unused archive deletion reservation", {
            objectKey,
            error: cleanupError,
          });
        });
    } else {
      // Attempt immediate best-effort R2 deletion while keeping the
      // HealthArchiveDeletion reservation until `reservationExpiresAt` passes
      // so any zombie late-finishing PUT is still swept by a delayed drain.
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
    }
    throw error;
  }
}

/**
 * Find pending stream-months with unarchived hot rows in `HealthReading`
 * (by default strictly closed UTC months older than `HEALTH_HOT_RETENTION_DAYS`)
 * and archive up to `maxMonths` segments, optionally pruning verified hot rows
 * once each stream's `HealthDay` v2 rollup is complete.
 * Skips streams with unreconciled tombstones (`reconciledAt IS NULL`) and
 * isolates failing months via exponential backoff in `HealthArchiveFailure`.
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

  const now = new Date();
  const unreconciledGuard = sql`NOT EXISTS (
    SELECT 1
    FROM "HealthReadingTombstone" t
    WHERE t."streamId" = ${healthStream.id}
      AND t."reconciledAt" IS NULL
  )`;

  const [eligibleStreams, backedOffRows] = await Promise.all([
    client
      .select({ id: healthStream.id })
      .from(healthStream)
      .where(
        pruneAfterArchive
          ? and(
              eq(healthStream.daysRolledUp, true),
              gte(healthStream.rollupVersion, CURRENT_HEALTH_ROLLUP_VERSION),
              unreconciledGuard,
            )
          : unreconciledGuard,
      )
      .orderBy(asc(healthStream.id)),
    client
      .select({
        streamId: healthArchiveFailure.streamId,
        monthKey: healthArchiveFailure.monthKey,
      })
      .from(healthArchiveFailure)
      .where(gt(healthArchiveFailure.nextRetryAt, now)),
  ]);

  const backedOffKeys = new Set(
    backedOffRows.map((row) => `${row.streamId}:${row.monthKey}`),
  );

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
      const targetKey = `${s.id}:${monthKey}`;
      if (
        !backedOffKeys.has(targetKey) &&
        (pruneAfterArchive || !liveSegmentKeys.has(targetKey))
      ) {
        targets.push({ streamId: s.id, monthKey });
      }
      afterStart = nextMonthStart;
    }
  }

  // Computed strictly over non-backed-off eligible months.
  const more = targets.length > maxMonths;
  const batch = targets.slice(0, maxMonths);
  const segments: HealthArchiveSegmentRow[] = [];
  let archivedSamples = 0;
  let prunedReadings = 0;
  let prunedParts = 0;

  for (const target of batch) {
    try {
      const result = await archiveHealthStreamMonth(db, bucket, {
        streamId: target.streamId,
        monthKey: target.monthKey,
        pruneAfterArchive,
      });
      await client
        .delete(healthArchiveFailure)
        .where(
          and(
            eq(healthArchiveFailure.streamId, target.streamId),
            eq(healthArchiveFailure.monthKey, target.monthKey),
          ),
        );
      if (result) {
        segments.push(result.segment);
        archivedSamples += result.segment.sampleCount;
        prunedReadings += result.prunedReadings;
        prunedParts += result.prunedParts;
      }
    } catch (error) {
      // SILENT: per-month failure is isolated, logged, and backed off in
      // HealthArchiveFailure so healthy months still archive & prune.
      const message = error instanceof Error ? error.message : String(error);
      log.error("Failed to archive health stream-month; backing off", {
        streamId: target.streamId,
        monthKey: target.monthKey,
        error,
      });
      const [streamExists] = await client
        .select({ id: healthStream.id })
        .from(healthStream)
        .where(eq(healthStream.id, target.streamId))
        .limit(1);
      if (streamExists) {
        const [existingFailure] = await client
          .select({ attempts: healthArchiveFailure.attempts })
          .from(healthArchiveFailure)
          .where(
            and(
              eq(healthArchiveFailure.streamId, target.streamId),
              eq(healthArchiveFailure.monthKey, target.monthKey),
            ),
          )
          .limit(1);
        const nextAttempts = (existingFailure?.attempts ?? 0) + 1;
        const failNow = new Date();
        const nextRetryAt = new Date(
          failNow.getTime() + archiveFailureBackoffMs(nextAttempts),
        );
        await client
          .insert(healthArchiveFailure)
          .values({
            streamId: target.streamId,
            monthKey: target.monthKey,
            attempts: nextAttempts,
            lastError: message,
            nextRetryAt,
            updatedAt: failNow,
          })
          .onConflictDoUpdate({
            target: [
              healthArchiveFailure.streamId,
              healthArchiveFailure.monthKey,
            ],
            set: {
              attempts: nextAttempts,
              lastError: message,
              nextRetryAt,
              updatedAt: failNow,
            },
          });
      }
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

  const { verification, records } = await verifyArchiveObject(
    bucket,
    {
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
    },
    { collectRecords: true },
  );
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
      for (let i = 0; i < uuids.length; i += UUID_QUERY_CHUNK_SIZE) {
        const chunk = uuids.slice(i, i + UUID_QUERY_CHUNK_SIZE);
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
        .select({
          objectKey: healthArchiveDeletion.objectKey,
          reservationExpiresAt: healthArchiveDeletion.reservationExpiresAt,
        })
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

      const finishDeletedRows = async (
        rows: ReadonlyArray<{
          objectKey: string;
          reservationExpiresAt: Date | null;
        }>,
      ) => {
        const now = new Date();
        const keys = rows.map((r) => r.objectKey);
        await txClient
          .update(healthArchiveSegment)
          .set({ erasedAt: now })
          .where(
            and(
              inArray(healthArchiveSegment.objectKey, keys),
              isNotNull(healthArchiveSegment.supersededAt),
              isNull(healthArchiveSegment.erasedAt),
            ),
          );
        const removableKeys: string[] = [];
        const retainedKeys: string[] = [];
        for (const row of rows) {
          if (
            row.reservationExpiresAt === null ||
            row.reservationExpiresAt <= now
          ) {
            removableKeys.push(row.objectKey);
          } else {
            retainedKeys.push(row.objectKey);
          }
        }
        if (removableKeys.length > 0) {
          await txClient
            .delete(healthArchiveDeletion)
            .where(inArray(healthArchiveDeletion.objectKey, removableKeys));
        }
        if (retainedKeys.length > 0) {
          await txClient
            .update(healthArchiveDeletion)
            .set({ lastError: null })
            .where(inArray(healthArchiveDeletion.objectKey, retainedKeys));
        }
      };

      try {
        await bucket.delete(eligibleKeys);
        await finishDeletedRows(eligibleRows);
        deletedCount += eligibleKeys.length;
      } catch (batchError) {
        // SILENT: batch delete failure is logged and retried per-key so every remaining key is still deleted.
        log.error("Batch R2 archive deletion failed; retrying individually", {
          batchSize: eligibleKeys.length,
          error: batchError,
        });
        for (const row of eligibleRows) {
          const key = row.objectKey;
          try {
            await bucket.delete(key);
            await finishDeletedRows([row]);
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
