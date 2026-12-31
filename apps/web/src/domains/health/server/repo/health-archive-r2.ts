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
  sql,
} from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import { arrayElement } from "~/server/db/helpers/array-param";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import {
  healthArchiveSegment,
  healthCoverage,
  healthOrigin,
  healthReading,
  healthReadingLocator,
  healthReadingPart,
  healthStream,
  type HealthArchiveSegmentRow,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { createLogger } from "~/server/observability/log";

import { originHash, type Origin } from "./detail-codec";

const log = createLogger("health-archive-r2");

const MONTH_KEY_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const LOCATOR_UPSERT_CHUNK_SIZE = 5_000;
const RESTORE_CHUNK_SIZE = 2_000;
const R2_DELETE_BATCH_SIZE = 1_000;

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
}

export interface ArchivePendingHealthReadingsResult {
  archivedMonths: number;
  archivedSamples: number;
  segments: HealthArchiveSegmentRow[];
  more: boolean;
}

export interface RestoreHealthSegmentResult {
  segmentId: string;
  verified: boolean;
  totalInSegment: number;
  restoredSamples: number;
  skippedTombstones: number;
  skippedExisting: number;
  restoredParts: number;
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
  const errors: string[] = [];
  if (seg.erasedAt !== null) {
    errors.push(`HealthArchiveSegment ${segmentId} is marked erased.`);
  }
  const obj = await bucket.get(seg.objectKey);
  if (!obj) {
    errors.push(`R2 object ${seg.objectKey} is missing.`);
    return {
      ok: false,
      segmentId: seg.id,
      objectKey: seg.objectKey,
      byteSize: 0,
      sha256: "",
      sampleCount: 0,
      errors,
    };
  }
  const bytes = toArrayBufferCopy(await obj.arrayBuffer());
  const actualSha256 = await sha256Hex(bytes);
  if (bytes.byteLength !== seg.byteSize) {
    errors.push(
      `Byte size mismatch: expected ${seg.byteSize}, got ${bytes.byteLength}.`,
    );
  }
  if (actualSha256 !== seg.sha256) {
    errors.push(
      `SHA-256 mismatch: expected ${seg.sha256}, got ${actualSha256}.`,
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
      ok: false,
      segmentId: seg.id,
      objectKey: seg.objectKey,
      byteSize: bytes.byteLength,
      sha256: actualSha256,
      sampleCount: 0,
      errors,
    };
  }

  if (records.length !== seg.sampleCount) {
    errors.push(
      `Sample count mismatch: expected ${seg.sampleCount}, got ${records.length}.`,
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
    if (minStartMs !== seg.minStart.getTime()) {
      errors.push(
        `minStart mismatch: expected ${seg.minStart.toISOString()}, got ${new Date(minStartMs).toISOString()}.`,
      );
    }
    if (maxStartMs !== seg.maxStart.getTime()) {
      errors.push(
        `maxStart mismatch: expected ${seg.maxStart.toISOString()}, got ${new Date(maxStartMs).toISOString()}.`,
      );
    }
    if (minEndMs !== seg.minEnd.getTime()) {
      errors.push(
        `minEnd mismatch: expected ${seg.minEnd.toISOString()}, got ${new Date(minEndMs).toISOString()}.`,
      );
    }
    if (maxEndMs !== seg.maxEnd.getTime()) {
      errors.push(
        `maxEnd mismatch: expected ${seg.maxEnd.toISOString()}, got ${new Date(maxEndMs).toISOString()}.`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    segmentId: seg.id,
    objectKey: seg.objectKey,
    byteSize: bytes.byteLength,
    sha256: actualSha256,
    sampleCount: records.length,
    errors,
  };
}

/**
 * Sync any tombstoned `HealthReading` rows (`start IS NULL`) for a stream
 * (or all streams if omitted) into `HealthReadingLocator` (`deleted = true`).
 */
async function syncHealthTombstonesToLocator(
  db: Database,
  streamId?: number,
): Promise<number> {
  const client = getDb(db);
  const result = await client.execute<{ uuid: string }>(sql`
    INSERT INTO "HealthReadingLocator" ("streamId", uuid, "segmentId", start, "end", deleted)
    SELECT r."streamId", r.uuid, NULL, NULL, NULL, true
    FROM "HealthReading" r
    WHERE r.start IS NULL
      ${streamId !== undefined ? sql`AND r."streamId" = ${streamId}` : sql``}
    ON CONFLICT ("streamId", uuid) DO UPDATE SET
      "segmentId" = NULL,
      start = NULL,
      "end" = NULL,
      deleted = true
    WHERE "HealthReadingLocator".deleted = false
    RETURNING uuid::text AS uuid
  `);
  return result.rows.length;
}

/**
 * Archive one stream-month from `HealthReading` (+ `HealthOrigin` + `HealthReadingPart`)
 * into an immutable versioned gzipped NDJSON segment in `ARCHIVE_BUCKET`,
 * record `HealthArchiveSegment` + `HealthReadingLocator` transactionally, and
 * verify the written object's byte size, SHA-256, and round-trip decode.
 */
export async function archiveHealthStreamMonth(
  db: Database,
  bucket: R2Bucket,
  input: { streamId: number; monthKey: string },
): Promise<ArchiveHealthStreamMonthResult | null> {
  const { streamId, monthKey } = input;
  const { monthStart, nextMonthStart } = monthKeyBounds(monthKey);
  const client = getDb(db);

  const [streamRow] = await client
    .select({
      id: healthStream.id,
      memberId: healthStream.memberId,
      type: healthStream.type,
    })
    .from(healthStream)
    .where(eq(healthStream.id, streamId))
    .limit(1);
  if (!streamRow) {
    throw new Error(`HealthStream ${streamId} not found.`);
  }

  // Sync any legacy tombstones for this stream so they are durably tracked in HealthReadingLocator.
  await syncHealthTombstonesToLocator(db, streamId);

  const [liveRows, existingSegments] = await Promise.all([
    client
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
    client
      .select()
      .from(healthArchiveSegment)
      .where(
        and(
          eq(healthArchiveSegment.streamId, streamId),
          eq(healthArchiveSegment.monthKey, monthKey),
          isNull(healthArchiveSegment.erasedAt),
        ),
      )
      .orderBy(desc(healthArchiveSegment.generation)),
  ]);

  const multipartUuids = liveRows
    .filter((row) => row.parts > 0)
    .map((row) => row.uuid);
  const partsByUuid = new Map<string, string[]>();
  if (multipartUuids.length > 0) {
    const partRows = await client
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

  // Merge hot rows over any previously archived segments for this stream-month
  // so re-archival/compaction remains lossless even if hot rows are later pruned.
  const mergedByUuid = new Map<string, ArchivedHealthSample>();
  for (const row of liveRows) {
    const uuid = row.uuid.toLowerCase();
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

  for (const prevSeg of existingSegments) {
    const prevRecords = await readArchiveSegmentRecords(
      bucket,
      prevSeg.objectKey,
    );
    if (!prevRecords) continue;
    for (const rec of prevRecords) {
      const uuid = rec.uuid.toLowerCase();
      if (!mergedByUuid.has(uuid)) {
        mergedByUuid.set(uuid, { ...rec, uuid });
      }
    }
  }

  // Drop any UUID that is tombstoned in HealthReading or HealthReadingLocator,
  // or whose hot HealthReading row moved to a different month.
  if (mergedByUuid.size > 0) {
    const candidateUuids = [...mergedByUuid.keys()];
    const [hotStates, deletedLocators] = await Promise.all([
      client
        .select({
          uuid: healthReading.uuid,
          start: healthReading.start,
        })
        .from(healthReading)
        .where(
          and(
            eq(healthReading.streamId, streamId),
            inArray(healthReading.uuid, candidateUuids),
          ),
        ),
      client
        .select({ uuid: healthReadingLocator.uuid })
        .from(healthReadingLocator)
        .where(
          and(
            eq(healthReadingLocator.streamId, streamId),
            inArray(healthReadingLocator.uuid, candidateUuids),
            eq(healthReadingLocator.deleted, true),
          ),
        ),
    ]);
    for (const row of deletedLocators) {
      mergedByUuid.delete(row.uuid.toLowerCase());
    }
    for (const row of hotStates) {
      const uuid = row.uuid.toLowerCase();
      if (
        row.start === null ||
        row.start < monthStart ||
        row.start >= nextMonthStart
      ) {
        mergedByUuid.delete(uuid);
      }
    }
  }

  const finalSamples = [...mergedByUuid.values()].sort(compareSamplesDesc);
  if (finalSamples.length === 0) return null;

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

  const segmentId = crypto.randomUUID();
  const nextGeneration = (existingSegments[0]?.generation ?? 0) + 1;
  const objectKey = healthArchiveObjectKey(
    streamRow.memberId,
    streamId,
    monthKey,
    segmentId,
  );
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
      generation: String(nextGeneration),
      sampleCount: String(encoded.sampleCount),
    },
  });

  let createdSegment: HealthArchiveSegmentRow;
  try {
    createdSegment = await withTransactionDatabase(db, async (tx) => {
      const txClient = getDb(tx);
      await advisoryXactLock(
        txClient,
        "health-type",
        `${streamRow.memberId}/${streamRow.type}`,
      );
      // Re-verify stream still exists under the advisory lock (guards against concurrent erase).
      const [liveStream] = await txClient
        .select({ id: healthStream.id })
        .from(healthStream)
        .where(eq(healthStream.id, streamId))
        .limit(1);
      if (!liveStream) {
        throw new Error(`HealthStream ${streamId} was erased during archival.`);
      }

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
      const committedGeneration = Math.max(
        nextGeneration,
        (latestGenRow?.generation ?? 0) + 1,
      );

      const [inserted] = await txClient
        .insert(healthArchiveSegment)
        .values({
          id: segmentId,
          streamId,
          monthKey,
          generation: committedGeneration,
          objectKey,
          byteSize: encoded.byteSize,
          sampleCount: encoded.sampleCount,
          minStart: new Date(minStartMs),
          maxStart: new Date(maxStartMs),
          minEnd: new Date(minEndMs),
          maxEnd: new Date(maxEndMs),
          sha256: encoded.sha256,
          archivedAt: new Date(),
          erasedAt: null,
        })
        .returning();

      for (let i = 0; i < finalSamples.length; i += LOCATOR_UPSERT_CHUNK_SIZE) {
        const chunk = finalSamples.slice(i, i + LOCATOR_UPSERT_CHUNK_SIZE);
        await txClient.execute(sql`
          INSERT INTO "HealthReadingLocator" ("streamId", uuid, "segmentId", start, "end", deleted)
          SELECT ${streamId}, u.uuid, ${segmentId}::uuid, u.start, u."end", false
          FROM unnest(
            ${orderedArrayLiteral(chunk.map((s) => s.uuid))}::uuid[],
            ${orderedArrayLiteral(chunk.map((s) => new Date(s.start)))}::timestamp[],
            ${orderedArrayLiteral(chunk.map((s) => new Date(s.end)))}::timestamp[]
          ) AS u(uuid, start, "end")
          ON CONFLICT ("streamId", uuid) DO UPDATE SET
            "segmentId" = excluded."segmentId",
            start = excluded.start,
            "end" = excluded."end"
          WHERE "HealthReadingLocator".deleted = false
        `);
      }

      // Opportunistically backfill missing HealthCoverage bounds if present.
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
            earliest: sql`CASE WHEN ${healthCoverage.earliest} IS NULL THEN ${minValid} ELSE LEAST(${healthCoverage.earliest}, ${minValid}) END`,
            latest: sql`CASE WHEN ${healthCoverage.latest} IS NULL THEN ${maxValid} ELSE GREATEST(${healthCoverage.latest}, ${maxValid}) END`,
          })
          .where(
            and(
              eq(healthCoverage.memberId, streamRow.memberId),
              eq(healthCoverage.type, streamRow.type),
            ),
          );
      }

      return inserted!;
    });
  } catch (error) {
    // Clean up the newly uploaded R2 object if the Postgres transaction failed.
    await bucket.delete(objectKey).catch((cleanupError) => {
      // SILENT: best-effort cleanup on rollback; original DB error is rethrown immediately below.
      log.error("Failed to delete orphaned archive object after rollback", {
        objectKey,
        error: cleanupError,
      });
    });
    throw error;
  }

  const verification = await verifyHealthArchiveSegment(db, bucket, segmentId);
  if (!verification.ok) {
    throw new Error(
      `Archived segment ${segmentId} failed verification: ${verification.errors.join("; ")}`,
    );
  }

  return { segment: createdSegment, verification };
}

/**
 * Find pending stream-months with unarchived live rows in `HealthReading`
 * (or rows modified since last archival) and archive up to `maxMonths` segments.
 */
export async function archivePendingHealthReadings(
  db: Database,
  bucket: R2Bucket,
  options: { maxMonths?: number } = {},
): Promise<ArchivePendingHealthReadingsResult> {
  const maxMonths = Math.max(1, options.maxMonths ?? 12);
  await syncHealthTombstonesToLocator(db);

  const client = getDb(db);
  const pending = await client.execute<{
    streamId: number;
    monthKey: string;
  }>(sql`
    SELECT DISTINCT
      r."streamId" AS "streamId",
      to_char(r.start, 'YYYY-MM') AS "monthKey"
    FROM "HealthReading" r
    LEFT JOIN "HealthReadingLocator" l
      ON l."streamId" = r."streamId" AND l.uuid = r.uuid
    WHERE r.start IS NOT NULL
      AND (l.uuid IS NULL OR (l.deleted = false AND l."segmentId" IS NULL))
    ORDER BY 1 ASC, 2 ASC
    LIMIT ${maxMonths + 1}
  `);

  const more = pending.rows.length > maxMonths;
  const targets = pending.rows.slice(0, maxMonths);
  const segments: HealthArchiveSegmentRow[] = [];
  let archivedSamples = 0;

  for (const target of targets) {
    const result = await archiveHealthStreamMonth(db, bucket, {
      streamId: Number(target.streamId),
      monthKey: target.monthKey,
    });
    if (result) {
      segments.push(result.segment);
      archivedSamples += result.segment.sampleCount;
    }
  }

  return {
    archivedMonths: segments.length,
    archivedSamples,
    segments,
    more,
  };
}

/**
 * Verify an archived R2 segment and losslessly restore its samples, origins,
 * and multipart payloads back into `HealthReading` / `HealthReadingPart`.
 * Idempotent on conflict and strictly honors tombstones in both `HealthReading`
 * and `HealthReadingLocator`.
 */
export async function verifyAndRestoreHealthSegment(
  db: Database,
  bucket: R2Bucket,
  segmentId: string,
): Promise<RestoreHealthSegmentResult> {
  const verification = await verifyHealthArchiveSegment(db, bucket, segmentId);
  if (!verification.ok) {
    throw new Error(
      `Cannot restore segment ${segmentId}: ${verification.errors.join("; ")}`,
    );
  }

  const client = getDb(db);
  const [seg] = await client
    .select({
      id: healthArchiveSegment.id,
      streamId: healthArchiveSegment.streamId,
      objectKey: healthArchiveSegment.objectKey,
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

  const records = await readArchiveSegmentRecords(bucket, seg.objectKey);
  if (!records) {
    throw new Error(`Archive object ${seg.objectKey} missing from R2.`);
  }

  return withTransactionDatabase(db, async (tx) => {
    const txClient = getDb(tx);
    await advisoryXactLock(
      txClient,
      "health-type",
      `${seg.memberId}/${seg.type}`,
    );

    const uuids = records.map((r) => r.uuid.toLowerCase());
    const tombstoned = new Set<string>();
    const existingLive = new Set<string>();

    if (uuids.length > 0) {
      const [existingReadings, deletedLocators] = await Promise.all([
        txClient
          .select({ uuid: healthReading.uuid, start: healthReading.start })
          .from(healthReading)
          .where(
            and(
              eq(healthReading.streamId, seg.streamId),
              inArray(healthReading.uuid, uuids),
            ),
          ),
        txClient
          .select({ uuid: healthReadingLocator.uuid })
          .from(healthReadingLocator)
          .where(
            and(
              eq(healthReadingLocator.streamId, seg.streamId),
              inArray(healthReadingLocator.uuid, uuids),
              eq(healthReadingLocator.deleted, true),
            ),
          ),
      ]);
      for (const row of deletedLocators) {
        tombstoned.add(row.uuid.toLowerCase());
      }
      for (const row of existingReadings) {
        const key = row.uuid.toLowerCase();
        if (row.start === null) tombstoned.add(key);
        else existingLive.add(key);
      }
    }

    let skippedTombstones = 0;
    let skippedExisting = 0;
    const toRestore: ArchivedHealthSample[] = [];
    for (const record of records) {
      const key = record.uuid.toLowerCase();
      if (tombstoned.has(key)) {
        skippedTombstones++;
      } else if (existingLive.has(key)) {
        skippedExisting++;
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
      restoredParts,
    };
  });
}

/**
 * Delete captured R2 archive object keys after consent erasure commits.
 * Logs any key that failed to delete so orphaned PHI is never dropped silently.
 */
export async function deleteArchiveObjects(
  bucket: R2Bucket | undefined,
  objectKeys: readonly string[],
): Promise<{ deletedCount: number; failedKeys: string[] }> {
  if (objectKeys.length === 0) return { deletedCount: 0, failedKeys: [] };
  if (!bucket) {
    log.error(
      "ARCHIVE_BUCKET unavailable during health consent erasure; archive objects could not be deleted",
      { keyCount: objectKeys.length, objectKeys },
    );
    return { deletedCount: 0, failedKeys: [...objectKeys] };
  }
  let deletedCount = 0;
  const failedKeys: string[] = [];
  for (let i = 0; i < objectKeys.length; i += R2_DELETE_BATCH_SIZE) {
    const batch = objectKeys.slice(i, i + R2_DELETE_BATCH_SIZE);
    try {
      await bucket.delete(batch);
      deletedCount += batch.length;
    } catch (batchError) {
      // SILENT: batch delete failure is logged and retried per-key so every remaining key is still deleted.
      log.error("Batch R2 archive deletion failed; retrying individually", {
        batchSize: batch.length,
        error: batchError,
      });
      for (const key of batch) {
        try {
          await bucket.delete(key);
          deletedCount++;
        } catch (keyError) {
          // SILENT: failure is logged and returned in failedKeys so erasure continues deleting all remaining keys.
          log.error("Failed to delete erased health archive object", {
            key,
            error: keyError,
          });
          failedKeys.push(key);
        }
      }
    }
  }
  return { deletedCount, failedKeys };
}
