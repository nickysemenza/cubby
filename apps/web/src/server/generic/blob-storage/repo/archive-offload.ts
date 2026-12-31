import type { R2Bucket, R2Conditional } from "@cloudflare/workers-types";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import type { z } from "zod";

import { getArchiveBucket } from "~/server/cf-env";
import { withInvocationDbReleased } from "~/server/db/request-scope";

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
export async function readArchiveJsonBlob<T>(
  bucket: R2Bucket,
  options: {
    key: string;
    schema: z.ZodType<T>;
    validate?: (value: T) => boolean;
    expectedSha256?: string;
    releaseDb?: boolean;
  },
): Promise<ReadArchiveJsonResult<T>> {
  const { key, schema, validate, expectedSha256, releaseDb = true } = options;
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

  let plain: Uint8Array;
  try {
    plain = await decodeGzipBytes(fetched.bytes);
  } catch (error) {
    return {
      status: "corrupt",
      etag: fetched.etag,
      reason: "decompress",
      error,
    };
  }

  if (expectedSha256 !== undefined) {
    const actualSha256 = await sha256Hex(plain);
    if (actualSha256 !== expectedSha256) {
      return {
        status: "corrupt",
        etag: fetched.etag,
        reason: "checksum",
        error: new Error(`Checksum mismatch for archive object ${key}`),
      };
    }
  }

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
