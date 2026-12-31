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
import { fromPartial } from "@total-typescript/shoehorn";

export interface StoredMemoryR2Object {
  bytes: Uint8Array<ArrayBuffer>;
  httpMetadata?: R2HTTPMetadata;
  customMetadata?: Record<string, string>;
  etag: string;
  uploaded: Date;
}

function normalizeEtag(etag: string): string {
  return etag.replace(/^"(.*)"$/u, "$1");
}

function matchesConditional(
  existing: StoredMemoryR2Object | undefined,
  onlyIf: R2PutOptions["onlyIf"],
): boolean {
  if (!onlyIf || "get" in onlyIf) return true;
  const { etagMatches, etagDoesNotMatch } = onlyIf;
  if (etagDoesNotMatch !== undefined) {
    if (etagDoesNotMatch === "*") {
      if (existing) return false;
    } else if (
      existing &&
      normalizeEtag(existing.etag) === normalizeEtag(etagDoesNotMatch)
    ) {
      return false;
    }
  }
  if (etagMatches !== undefined) {
    if (etagMatches === "*") {
      if (!existing) return false;
    } else if (
      !existing ||
      normalizeEtag(existing.etag) !== normalizeEtag(etagMatches)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Shared in-memory `R2Bucket` implementation for unit and integration tests
 * that executes real gzipped object writes, conditional `onlyIf` puts, reads,
 * `head`, prefix listings, batch deletes, and multipart uploads.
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
  let nextVersion = 1;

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
    ): Promise<R2Object | null> {
      const existing = store.get(key);
      if (!matchesConditional(existing, options?.onlyIf)) {
        return null;
      }
      const bytes = await toBytes(value);
      // Re-check precondition after awaiting async body consumption so
      // concurrent conditional writers see first-writer-wins semantics.
      if (!matchesConditional(store.get(key), options?.onlyIf)) {
        return null;
      }
      const etag = `mem-${key}-${bytes.byteLength}-${nextVersion++}`;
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
          const etag = `mem-${key}-${totalBytes}-${nextVersion++}`;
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
