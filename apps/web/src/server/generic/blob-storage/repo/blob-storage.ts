import { sha256Hex } from "@cubby/schemas/values/sha256";
import type { z } from "zod";

/**
 * Generic object-storage seam for binary or compressed JSON blobs stored in R2
 * (`MEDIA_BUCKET` in production, file/memory-backed in tests).
 */
export interface ObjectBlobStorage {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  /** Throws when the object is missing or unreadable. */
  get(key: string): Promise<Uint8Array>;
  /** A missing object is not an error. */
  delete(key: string): Promise<void>;
}

/**
 * Attempt-specific key outside `R2_KEY_PREFIX` so non-media blobs do not
 * trigger `cubby/images/` or `cubby/documents/` R2 notifications or AI Search.
 * Appending a unique `attemptId` guarantees delayed cleanup cannot delete a
 * replacement's bytes.
 */
export const attemptBlobKey = (
  prefix: string,
  ownerId: string,
  attemptId: string,
  extension = "",
): string => `${prefix}/${ownerId}/${attemptId}${extension}`;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function transformBytes(
  bytes: Uint8Array,
  stream: CompressionStream | DecompressionStream,
): Promise<Uint8Array> {
  const writer = stream.writable.getWriter();
  const writePromise = writer
    .write(new Uint8Array(bytes))
    .then(() => writer.close());
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.readable.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    chunks.push(value);
    total += value.byteLength;
  }
  await writePromise;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function encodeGzipJson<T>(
  schema: z.ZodType<T>,
  value: T,
): Promise<Uint8Array> {
  const parsed = schema.parse(value);
  return transformBytes(
    encoder.encode(JSON.stringify(parsed)),
    new CompressionStream("gzip"),
  );
}

export async function decodeGzipJson<T>(
  schema: z.ZodType<T>,
  bytes: Uint8Array,
): Promise<T> {
  const isGzip =
    bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  const plain = isGzip
    ? await transformBytes(bytes, new DecompressionStream("gzip"))
    : bytes;
  return schema.parse(JSON.parse(decoder.decode(plain)));
}

export async function putJsonBlob<T>(
  storage: ObjectBlobStorage,
  key: string,
  schema: z.ZodType<T>,
  value: T,
): Promise<void> {
  const bytes = await encodeGzipJson(schema, value);
  await storage.put(key, bytes, "application/gzip");
}

/**
 * Store an immutable JSON payload gzipped in R2 under `<prefix>/<sha256>.json.gz`,
 * hashing the complete Zod-parsed serialization so distinct payloads never collide
 * while identical payloads deduplicate cleanly outside `R2_KEY_PREFIX`.
 */
export async function putContentAddressedJsonBlob<T>(
  storage: ObjectBlobStorage,
  prefix: string,
  schema: z.ZodType<T>,
  value: T,
): Promise<string> {
  const parsed = schema.parse(value);
  const serialized = JSON.stringify(parsed);
  const payloadHash = await sha256Hex(serialized);
  const key = `${prefix.replace(/\/+$/u, "")}/${payloadHash}.json.gz`;
  const bytes = await transformBytes(
    encoder.encode(serialized),
    new CompressionStream("gzip"),
  );
  await storage.put(key, bytes, "application/gzip");
  return key;
}

export async function getJsonBlob<T>(
  storage: ObjectBlobStorage,
  key: string,
  schema: z.ZodType<T>,
): Promise<T> {
  const bytes = await storage.get(key);
  return decodeGzipJson(schema, bytes);
}

export function createMemoryBlobStorage(): ObjectBlobStorage & {
  objects: Map<string, Uint8Array>;
} {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    put: async (key, bytes) => {
      objects.set(key, new Uint8Array(bytes));
    },
    get: async (key) => {
      const bytes = objects.get(key);
      if (!bytes) {
        throw new Error(`Blob object not found: ${key}`);
      }
      return new Uint8Array(bytes);
    },
    delete: async (key) => {
      objects.delete(key);
    },
  };
}

let registeredProductionStorage: ObjectBlobStorage | null = null;
let testBlobStorage: ObjectBlobStorage | null = null;

/** Registered once at Worker startup so repository modules stay decoupled from Worker bindings. */
export function registerProductionBlobStorage(
  storage: ObjectBlobStorage,
): void {
  registeredProductionStorage = storage;
}

/** Test-only hook installed by `tooling/test/test-setup.ts` when `MEDIA_BUCKET` is absent. */
export function setTestBlobStorage(storage: ObjectBlobStorage | null): void {
  testBlobStorage = storage;
}

function activeBlobStorage(): ObjectBlobStorage {
  const storage = testBlobStorage ?? registeredProductionStorage;
  if (!storage) {
    throw new Error(
      "ObjectBlobStorage is not registered in the current runtime",
    );
  }
  return storage;
}

export const productionBlobStorage: ObjectBlobStorage = {
  put: (key, bytes, contentType) =>
    activeBlobStorage().put(key, bytes, contentType),
  get: (key) => activeBlobStorage().get(key),
  delete: (key) => activeBlobStorage().delete(key),
};
