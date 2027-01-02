import type { R2Bucket, R2Conditional } from "@cloudflare/workers-types";
import { sha256HexSchema } from "@cubby/schemas/identifier-fields";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { z } from "zod";

import { getArchiveBucket } from "~/server/cf-env";
import { withInvocationDbReleased } from "~/server/db/request-scope";
import { canonicalJson } from "~/server/lib/canonical-json";

import { decodeGzipBytes, encodeGzipBytes } from "./blob-storage";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const SAFE_KEY_SEGMENT = /^[A-Za-z0-9._-]+$/u;

function assertSafeSegment(segment: string, label: string): string {
  if (
    !segment ||
    segment === "." ||
    segment === ".." ||
    !SAFE_KEY_SEGMENT.test(segment)
  ) {
    throw new Error(`Invalid archive key ${label}`);
  }
  return segment;
}

/**
 * Build a traversal-safe object key in private `ARCHIVE_BUCKET` (`cubby-archive`):
 * `<prefix>/<seg1>/<seg2>...<extension>`.
 */
export function archiveBlobKey(
  prefix: string,
  segments: readonly string[],
  extension = ".json.gz",
): string {
  const prefixParts = prefix
    .split("/")
    .filter((part) => part.length > 0)
    .map((part) => assertSafeSegment(part, "prefix segment"));
  if (prefixParts.length === 0) {
    throw new Error("Invalid archive key prefix");
  }
  if (segments.length === 0) {
    throw new Error("Archive key requires at least one segment");
  }
  const safeSegments = segments.map((segment) =>
    assertSafeSegment(segment, "segment"),
  );
  if (extension && !/^\.[A-Za-z0-9._-]+$/u.test(extension)) {
    throw new Error("Invalid archive key extension");
  }
  return `${prefixParts.join("/")}/${safeSegments.join("/")}${extension}`;
}

/** Resolve the private `ARCHIVE_BUCKET` binding, honoring an explicit `null` opt-out. */
export function resolveArchiveBucket(
  override?: R2Bucket | null,
): R2Bucket | null {
  return override !== undefined ? override : (getArchiveBucket() ?? null);
}

async function runArchiveIo<T>(
  releaseDb: boolean,
  work: () => Promise<T>,
): Promise<T> {
  return releaseDb ? withInvocationDbReleased(work) : work();
}

type ArchiveCorruptReason =
  | "decompress"
  | "checksum"
  | "json"
  | "schema"
  | "unusable";

type ReadArchiveJsonResult<T> =
  | { status: "hit"; value: T; etag: string }
  | { status: "miss" }
  | {
      status: "corrupt";
      etag: string;
      reason: ArchiveCorruptReason;
      error: unknown;
    }
  | { status: "error"; error: unknown };

/**
 * Read, decompress, optionally checksum-verify, and validate a gzipped JSON
 * object from private `ARCHIVE_BUCKET`. Releases the invocation DB pool across
 * the R2 fetch and body read by default so network latency never holds Neon
 * connections.
 */
type DecodeVerifyResult =
  | { ok: true; plain: Uint8Array }
  | { ok: false; reason: "decompress" | "checksum"; error: unknown };

async function decodeAndVerifyArchiveBytes(
  storedBytes: Uint8Array,
  key: string,
  expectedBytes: number | undefined,
  expectedSha256: string | undefined,
  errorPrefix: string,
): Promise<DecodeVerifyResult> {
  let plain: Uint8Array;
  try {
    plain = await decodeGzipBytes(storedBytes);
  } catch (error) {
    return { ok: false, reason: "decompress", error };
  }
  if (expectedBytes !== undefined && plain.byteLength !== expectedBytes) {
    return {
      ok: false,
      reason: "checksum",
      error: new Error(
        `${errorPrefix} byte length mismatch for ${key} (expected ${expectedBytes}, got ${plain.byteLength})`,
      ),
    };
  }
  if (expectedSha256 !== undefined) {
    const actualSha256 = await sha256Hex(plain);
    if (actualSha256 !== expectedSha256) {
      return {
        ok: false,
        reason: "checksum",
        error: new Error(
          `${errorPrefix} SHA-256 mismatch for ${key} (expected ${expectedSha256}, got ${actualSha256})`,
        ),
      };
    }
  }
  return { ok: true, plain };
}

export async function readArchiveJsonBlob<T>(
  bucket: R2Bucket,
  options: {
    key: string;
    schema: z.ZodType<T>;
    validate?: (value: T) => boolean;
    expectedSha256?: string;
    expectedBytes?: number;
    releaseDb?: boolean;
  },
): Promise<ReadArchiveJsonResult<T>> {
  const {
    key,
    schema,
    validate,
    expectedSha256,
    expectedBytes,
    releaseDb = true,
  } = options;
  let fetched: { bytes: Uint8Array; etag: string } | null;
  try {
    fetched = await runArchiveIo(releaseDb, async () => {
      const obj = await bucket.get(key);
      if (!obj) return null;
      const bytes = new Uint8Array(await obj.arrayBuffer());
      return { bytes, etag: obj.etag };
    });
  } catch (error) {
    return { status: "error", error };
  }
  if (!fetched) return { status: "miss" };

  const verified = await decodeAndVerifyArchiveBytes(
    fetched.bytes,
    key,
    expectedBytes,
    expectedSha256,
    "Archive object",
  );
  if (!verified.ok) {
    return {
      status: "corrupt",
      etag: fetched.etag,
      reason: verified.reason,
      error: verified.error,
    };
  }
  const { plain } = verified;

  let decodedJson: unknown;
  try {
    decodedJson = JSON.parse(decoder.decode(plain));
  } catch (error) {
    return { status: "corrupt", etag: fetched.etag, reason: "json", error };
  }

  const parsed = schema.safeParse(decodedJson);
  if (!parsed.success) {
    return {
      status: "corrupt",
      etag: fetched.etag,
      reason: "schema",
      error: parsed.error,
    };
  }

  if (validate && !validate(parsed.data)) {
    return {
      status: "corrupt",
      etag: fetched.etag,
      reason: "unusable",
      error: new Error(`Archive object ${key} failed usability validation`),
    };
  }

  return { status: "hit", value: parsed.data, etag: fetched.etag };
}

type PutArchiveJsonResult =
  | {
      status: "stored";
      key: string;
      etag: string;
      bytes: number;
      compressedBytes: number;
      sha256: string;
    }
  | { status: "conflict"; key: string };

async function putArchiveJsonBlob<T>(
  bucket: R2Bucket,
  options: {
    key: string;
    schema: z.ZodType<T>;
    value: T;
    customMetadata?: Record<string, string>;
    onlyIf?: R2Conditional;
    verifyHead?: boolean;
    releaseDb?: boolean;
  },
): Promise<PutArchiveJsonResult> {
  const {
    key,
    schema,
    value,
    customMetadata,
    onlyIf,
    verifyHead = false,
    releaseDb = true,
  } = options;
  const parsed = schema.parse(value);
  const plainBytes = encoder.encode(JSON.stringify(parsed));
  const [sha256, compressed] = await Promise.all([
    sha256Hex(plainBytes),
    encodeGzipBytes(plainBytes),
  ]);

  const uploaded = await runArchiveIo(releaseDb, async () => {
    const putResult = await bucket.put(key, compressed, {
      httpMetadata: {
        contentType: "application/json",
        contentEncoding: "gzip",
      },
      customMetadata: {
        ...customMetadata,
        sha256,
      },
      ...(onlyIf ? { onlyIf } : {}),
    });
    if (!putResult) return null;
    if (putResult.size !== compressed.byteLength) {
      throw new Error(
        `Archive R2 upload size mismatch for ${key}: expected ${compressed.byteLength}, got ${putResult.size}`,
      );
    }
    if (verifyHead) {
      const head = await bucket.head(key);
      if (!head || head.size !== compressed.byteLength) {
        throw new Error(`Archive R2 head verification failed for ${key}`);
      }
    }
    return putResult;
  });

  if (!uploaded) {
    return { status: "conflict", key };
  }

  return {
    status: "stored",
    key,
    etag: uploaded.etag,
    bytes: plainBytes.byteLength,
    compressedBytes: compressed.byteLength,
    sha256,
  };
}

type PublishArchiveJsonOnceResult<T> =
  | { status: "published"; value: T }
  | { status: "winner"; value: T }
  | { status: "write-failed"; value: T; error: unknown };

/**
 * Atomic first-writer-wins publication for replay caches stored in R2:
 * - Fresh writes use `onlyIf: { etagDoesNotMatch: "*" }`, so concurrent
 *   producers (or a caller recovering from a transient `get` error) never
 *   clobber an earlier winning answer.
 * - Corrupt-entry repairs pass `replaceEtag` (`onlyIf: { etagMatches }`), so a
 *   repair never overwrites a concurrent writer that already repaired the key.
 * - On precondition conflict, re-reads and returns the winning stored value
 *   when usable, or performs one bounded repair/retry if the winning object was
 *   corrupt or expired.
 */
export async function publishArchiveJsonOnce<T>(
  bucket: R2Bucket,
  options: {
    key: string;
    schema: z.ZodType<T>;
    value: T;
    validate?: (value: T) => boolean;
    replaceEtag?: string;
    customMetadata?: Record<string, string>;
    releaseDb?: boolean;
    onWriteError?: (error: unknown) => void;
    onReadError?: (error: unknown) => void;
  },
): Promise<PublishArchiveJsonOnceResult<T>> {
  const {
    key,
    schema,
    value,
    validate,
    customMetadata,
    releaseDb = true,
    onWriteError,
    onReadError,
  } = options;

  let onlyIf: R2Conditional =
    options.replaceEtag !== undefined
      ? { etagMatches: options.replaceEtag }
      : { etagDoesNotMatch: "*" };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let putOutcome: PutArchiveJsonResult;
    try {
      putOutcome = await putArchiveJsonBlob(bucket, {
        key,
        schema,
        value,
        customMetadata,
        onlyIf,
        releaseDb,
      });
    } catch (error) {
      // A competing writer to the same key can trigger R2's 1-write/sec HTTP 429
      // (or another write exception after committing elsewhere). Read back any
      // winning stored value before falling back to the local response.
      const existing = await readArchiveJsonBlob(bucket, {
        key,
        schema,
        validate,
        releaseDb,
      });
      if (existing.status === "hit") {
        return { status: "winner", value: existing.value };
      }
      onWriteError?.(error);
      return { status: "write-failed", value, error };
    }

    if (putOutcome.status === "stored") {
      return { status: "published", value };
    }

    const existing = await readArchiveJsonBlob(bucket, {
      key,
      schema,
      validate,
      releaseDb,
    });
    if (existing.status === "hit") {
      return { status: "winner", value: existing.value };
    }
    if (existing.status === "error") {
      onReadError?.(existing.error);
      return { status: "write-failed", value, error: existing.error };
    }
    onlyIf =
      existing.status === "corrupt"
        ? { etagMatches: existing.etag }
        : { etagDoesNotMatch: "*" };
  }

  return {
    status: "write-failed",
    value,
    error: new Error(`Concurrent archive publication conflict on ${key}`),
  };
}

/**
 * Pointer written into a Postgres JSONB field in place of a bulky value that
 * has been offloaded to private `ARCHIVE_BUCKET`. Recorded under the sentinel
 * `__r2Archive` key so SQL predicates can detect offloaded fields in place.
 */
export const ARCHIVE_POINTER_KEY = "__r2Archive";

export const archiveBlobPointerSchema = z.object({
  version: z.literal(1),
  key: z.string().min(1),
  sha256: sha256HexSchema,
  bytes: z.number().int().nonnegative(),
});
export type ArchiveBlobPointer = z.infer<typeof archiveBlobPointerSchema>;

const archivedFieldSchema = z.object({
  [ARCHIVE_POINTER_KEY]: archiveBlobPointerSchema,
});

/** Wrap a pointer into the sentinel-keyed object stored in Postgres JSONB. */
export function makeArchivedFieldPointer(pointer: ArchiveBlobPointer): {
  [ARCHIVE_POINTER_KEY]: ArchiveBlobPointer;
} {
  return { [ARCHIVE_POINTER_KEY]: pointer };
}

/** Return the archive pointer stored on this JSONB field, or `null` otherwise. */
export function parseArchivedFieldPointer(
  value: unknown,
): ArchiveBlobPointer | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (!(ARCHIVE_POINTER_KEY in value)) return null;
  const parsed = archivedFieldSchema.safeParse(value);
  return parsed.success ? parsed.data[ARCHIVE_POINTER_KEY] : null;
}

/**
 * Canonicalize `value`, gzip + SHA-256 it, upload under `key`, and verify by
 * reading the stored object back. All R2 I/O runs inside
 * `withInvocationDbReleased` by default so network latency never holds a Neon
 * pool connection. Returns the resulting pointer and whether the key already
 * had an object in R2 before this upload.
 *
 * Immutable per-attempt keys should pass `onlyIf: { etagDoesNotMatch: "*" }`
 * so concurrent writers can never clobber another attempt's object, and
 * `cleanupOnFailure: true` so a read-back verification failure drops the
 * just-uploaded orphan from R2 before rethrowing.
 */
export async function putAndVerifyArchiveJsonBlob(
  bucket: R2Bucket,
  options: {
    key: string;
    value: unknown;
    customMetadata?: Record<string, string>;
    releaseDb?: boolean;
    onlyIf?: R2Conditional;
    cleanupOnFailure?: boolean;
  },
): Promise<{ pointer: ArchiveBlobPointer; existedBefore: boolean }> {
  const {
    key,
    value,
    customMetadata,
    releaseDb = true,
    onlyIf,
    cleanupOnFailure = false,
  } = options;
  const canonical = canonicalJson(z.json().parse(value));
  const canonicalBytes = encoder.encode(canonical);
  const bytes = canonicalBytes.byteLength;
  const [sha256, compressed] = await Promise.all([
    sha256Hex(canonicalBytes),
    encodeGzipBytes(canonicalBytes),
  ]);

  return runArchiveIo(releaseDb, async () => {
    // When `onlyIf: { etagDoesNotMatch: "*" }` is set (e.g. unique per-attempt
    // keys), R2 atomically rejects pre-existing keys on `put`, so a prior
    // `head` is redundant and wastes a full R2 round trip per blob.
    const existedBefore =
      onlyIf?.etagDoesNotMatch === "*"
        ? false
        : (await bucket.head(key)) !== null;

    const putResult = await bucket.put(key, compressed, {
      httpMetadata: {
        contentType: "application/json",
        contentEncoding: "gzip",
      },
      customMetadata: {
        ...customMetadata,
        sha256,
        uncompressedBytes: String(bytes),
      },
      ...(onlyIf ? { onlyIf } : {}),
    });
    if (!putResult) {
      throw new Error(
        `Archive R2 upload precondition failed for ${key} (object already exists)`,
      );
    }

    try {
      const verified = await bucket.get(key);
      if (!verified) {
        throw new Error(
          `Archive R2 verification: missing object after put for ${key}`,
        );
      }
      const storedBytes = new Uint8Array(await verified.arrayBuffer());
      const check = await decodeAndVerifyArchiveBytes(
        storedBytes,
        key,
        bytes,
        sha256,
        "Archive R2 verification",
      );
      if (!check.ok) {
        throw check.error;
      }

      return {
        pointer: { version: 1, key, sha256, bytes },
        existedBefore,
      };
    } catch (error) {
      if (cleanupOnFailure && !existedBefore) {
        try {
          await bucket.delete(key);
        } catch {
          // SILENT: Verification failed after our put committed a fresh object;
          // best-effort delete drops the orphan before rethrowing the original
          // error. Suppresses delete errors so the verification error is preserved.
        }
      }
      throw error;
    }
  });
}

/**
 * Best-effort batch delete of unreferenced archive keys (in R2's 1,000-key
 * chunks), releasing the invocation DB pool across the R2 call by default.
 */
export async function deleteArchiveKeys(
  bucket: R2Bucket,
  keys: readonly string[],
  options: { releaseDb?: boolean } = {},
): Promise<void> {
  if (keys.length === 0) return;
  const releaseDb = options.releaseDb ?? true;
  const CHUNK_SIZE = 1_000;
  await runArchiveIo(releaseDb, async () => {
    for (let offset = 0; offset < keys.length; offset += CHUNK_SIZE) {
      const chunk = keys.slice(offset, offset + CHUNK_SIZE);
      try {
        await bucket.delete(chunk);
      } catch {
        // SILENT: Leave unreferenced attempt orphans rather than crash cleanup.
      }
    }
  });
}

type FetchedArchiveBytes =
  | { status: "hit"; plain: Uint8Array; sha256: string }
  | { status: "miss" }
  | { status: "error" };

/**
 * Transparently hydrate any `{ __r2Archive: ... }` pointer fields across a
 * batch of JSONB records. Fetches each unique pointer key once with bounded
 * concurrency, then independently verifies the uncompressed byte length and
 * SHA-256 of EACH pointer (never reuses one pointer's verification result for
 * another) against the fetched bytes, optionally `parseValue`s the restored
 * JSON, and swaps in `fallback(pointer)` when the bucket is unbound, the
 * object is missing, unreadable, tampered with, or fails domain parsing. A
 * successfully resolved JSON `null` survives hydration as `null` (not
 * replaced by `fallback`). Records without any archive pointers pass through
 * untouched with zero R2 calls.
 */
export async function hydrateArchivedJsonFields<T, V>(
  records: readonly T[],
  options: {
    bucket?: R2Bucket | null;
    concurrency?: number;
    parseValue?: (raw: unknown, pointer: ArchiveBlobPointer) => V;
    fallback: (pointer: ArchiveBlobPointer) => V;
    releaseDb?: boolean;
  },
): Promise<T[]> {
  const { concurrency = 8, parseValue, fallback, releaseDb = true } = options;

  const pointersByEntry: Array<
    Array<{ field: string; pointer: ArchiveBlobPointer }>
  > = [];
  const uniqueKeys: string[] = [];
  const seenKeys = new Set<string>();

  for (const record of records) {
    const entryPointers: Array<{
      field: string;
      pointer: ArchiveBlobPointer;
    }> = [];
    if (record && typeof record === "object" && !Array.isArray(record)) {
      for (const [field, value] of Object.entries(record)) {
        const pointer = parseArchivedFieldPointer(value);
        if (!pointer) continue;
        entryPointers.push({ field, pointer });
        if (!seenKeys.has(pointer.key)) {
          seenKeys.add(pointer.key);
          uniqueKeys.push(pointer.key);
        }
      }
    }
    pointersByEntry.push(entryPointers);
  }

  if (uniqueKeys.length === 0) return [...records];

  const bucket = resolveArchiveBucket(options.bucket);
  const fetchedByKey = new Map<string, FetchedArchiveBytes>();

  if (bucket) {
    const workerCount = Math.min(Math.max(1, concurrency), uniqueKeys.length);
    let cursor = 0;
    await runArchiveIo(releaseDb, async () => {
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          for (;;) {
            const index = cursor++;
            const key = uniqueKeys[index];
            if (!key) return;
            try {
              const obj = await bucket.get(key);
              if (!obj) {
                fetchedByKey.set(key, { status: "miss" });
                continue;
              }
              const compressed = new Uint8Array(await obj.arrayBuffer());
              let plain: Uint8Array;
              try {
                plain = await decodeGzipBytes(compressed);
              } catch {
                // SILENT: A corrupt gzip body falls through to fallback via the
                // tagged error status; every pointer sharing this key fails.
                fetchedByKey.set(key, { status: "error" });
                continue;
              }
              const sha256 = await sha256Hex(plain);
              fetchedByKey.set(key, { status: "hit", plain, sha256 });
            } catch {
              // SILENT: Transient R2 fetch error flows into fallback via the
              // tagged error status for every pointer sharing this key.
              fetchedByKey.set(key, { status: "error" });
            }
          }
        }),
      );
    });
  }

  const resolvePointer = (
    pointer: ArchiveBlobPointer,
  ): { ok: true; value: V } | { ok: false } => {
    if (!bucket) return { ok: false };
    const fetched = fetchedByKey.get(pointer.key);
    if (!fetched || fetched.status !== "hit") return { ok: false };
    if (fetched.plain.byteLength !== pointer.bytes) return { ok: false };
    if (fetched.sha256 !== pointer.sha256) return { ok: false };
    let decoded: unknown;
    try {
      decoded = JSON.parse(decoder.decode(fetched.plain));
    } catch {
      return { ok: false };
    }
    try {
      return {
        ok: true,
        value: parseValue ? parseValue(decoded, pointer) : (decoded as V),
      };
    } catch {
      // SILENT: Fall back to the structured placeholder when a stored object
      // is unparsable in the domain schema.
      return { ok: false };
    }
  };

  return records.map((record, index) => {
    const entryPointers = pointersByEntry[index];
    if (!entryPointers || entryPointers.length === 0) return record;
    const hydrated: Record<string, unknown> = {
      ...(record as Record<string, unknown>),
    };
    for (const { field, pointer } of entryPointers) {
      const resolved = resolvePointer(pointer);
      hydrated[field] = resolved.ok ? resolved.value : fallback(pointer);
    }
    return hydrated as T;
  });
}
