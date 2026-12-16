import type { R2Bucket, R2ObjectBody } from "@cloudflare/workers-types";
import { ALLOWED_IMAGE_TYPES } from "@cubby/schemas/image";
import {
  assertResponseContentType,
  ExternalFetchError,
  fetchExternalResponse,
  MAX_EXTERNAL_IMAGE_BYTES,
  readResponseWithLimit,
  sanitizeExternalUrl,
} from "@cubby/shared/external-fetch";

import { env } from "~/env";
import { getMediaBucket } from "~/server/cf-env";
import { getR2PublicUrl } from "~/server/clients/r2-public-url";
import { AppError, createAppError } from "~/server/errors/app-error";
import {
  cacheControlForObjectKey,
  signR2DownloadGrant,
  signR2UploadGrant,
} from "~/server/http/r2-grants";
import { createLogger } from "~/server/observability/log";

const log = createLogger("fetchAndStoreImage");

function requireMediaBucket(): R2Bucket {
  const bucket = getMediaBucket();
  if (!bucket) {
    throw new Error(
      "MEDIA_BUCKET binding is unavailable in the current runtime",
    );
  }
  return bucket;
}

function objectHeaders(object: {
  httpMetadata?: R2ObjectBody["httpMetadata"];
  httpEtag?: string;
  size: number;
  range?: { offset?: number; length?: number };
}): Headers {
  const headers = new Headers();
  if (object.httpMetadata?.contentType) {
    headers.set("content-type", object.httpMetadata.contentType);
  }
  if (object.httpMetadata?.cacheControl) {
    headers.set("cache-control", object.httpMetadata.cacheControl);
  }
  if (object.httpEtag) {
    headers.set("etag", object.httpEtag);
  }
  const length = object.range?.length ?? object.size;
  headers.set("content-length", String(length));
  if (object.range && object.size > 0 && length > 0) {
    const start = object.range.offset ?? 0;
    const end = Math.min(start + length - 1, object.size - 1);
    headers.set("content-range", `bytes ${start}-${end}/${object.size}`);
  }
  return headers;
}

interface PresignedUrlParams {
  key: string;
  contentType: string;
  expiresIn?: number; // in seconds
  maxBytes?: number;
}

/** Companion input/output grants use this bounded lifetime. */
export const PRESIGNED_URL_DEFAULT_EXPIRY_SECONDS = 300;

/**
 * Mint an HMAC-signed Worker URL (`PUT /api/uploads?token=...`) that streams
 * directly into `env.MEDIA_BUCKET` while enforcing the validated Content-Type,
 * size limit, and expiry without exposing S3 credentials.
 */
export const generatePresignedUploadUrl = async ({
  key,
  contentType,
  expiresIn = PRESIGNED_URL_DEFAULT_EXPIRY_SECONDS,
  maxBytes,
}: PresignedUrlParams): Promise<string> =>
  signR2UploadGrant({ key, contentType, expiresIn, maxBytes });

/**
 * Authorize one companion attempt to read an original through a short-lived
 * HMAC-signed Worker URL (`GET /api/media-grants?token=...`).
 */
export const generatePresignedDownloadUrl = async ({
  key,
  expiresIn = PRESIGNED_URL_DEFAULT_EXPIRY_SECONDS,
}: Pick<PresignedUrlParams, "key" | "expiresIn">): Promise<string> =>
  signR2DownloadGrant({ key, expiresIn });

/**
 * Map common content types to file extensions
 */
export const contentTypeToExtension = (contentType: string): string => {
  switch (contentType) {
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    case "image/png":
      return "png";
    case "image/gif":
      return "gif";
    case "image/webp":
      return "webp";
    case "image/avif":
      return "avif";
    case "image/heic":
      return "heic";
    case "image/heif":
      return "heif";
    default:
      return "jpg";
  }
};

/**
 * Generate a key for an image file
 */
export const generateImageKey = (filename: string): string => {
  const timestamp = Date.now();
  const sanitizedFilename = filename.replace(/[^a-zA-Z0-9.-]/g, "_");
  const extension = sanitizedFilename.split(".").pop() || "";
  const baseName = sanitizedFilename.replace(`.${extension}`, "");

  const prefix = env.R2_KEY_PREFIX;
  // Distinct attempts must never share an object key: an idempotency loser is
  // allowed to clean up its own R2 object without risking the winner's bytes.
  return `${prefix}/images/${baseName}-${timestamp}-${crypto.randomUUID()}.${extension}`;
};

/**
 * Keys for image-analysis renditions, under this deployment's prefix like
 * every other object: the description model reads them back through the
 * public URL, which serves only `{prefix}/` keys. `staging` is the one key a
 * companion device normalizes into; `input` is the immutable snapshot an
 * attempt analyzed.
 */
export const imageAnalysisKey = (
  kind: "staging" | "input",
  attemptId: string,
): string =>
  kind === "staging"
    ? `${env.R2_KEY_PREFIX}/analysis-staging/${attemptId}.jpg`
    : `${env.R2_KEY_PREFIX}/analysis-inputs/${attemptId}-${crypto.randomUUID()}.jpg`;

/**
 * Generate a key for a document (PDF manual). Unlike images, the original
 * filename is preserved (no timestamp) so the public URL stays readable, and
 * an optional folder (the owning entity's shortcode) namespaces the object:
 * `{prefix}/documents/P-0123/blender-manual.pdf`. Collisions are handled by
 * the shared service allocator via a DB key lookup.
 */
export const generateDocumentKey = (
  filename: string,
  folder?: string,
): string => {
  // Sanitization doubles as path-traversal defense: "/" and "." sequences in
  // the folder can't escape the documents/ prefix.
  const sanitizedFilename = filename.replace(/[^a-zA-Z0-9._-]/g, "_");
  const sanitizedFolder = folder?.replace(/[^a-zA-Z0-9_-]/g, "_");
  const prefix = env.R2_KEY_PREFIX;
  const folderSegment = sanitizedFolder ? `${sanitizedFolder}/` : "";
  return `${prefix}/documents/${folderSegment}${sanitizedFilename}`;
};

/**
 * Delete an object from R2 storage via the native `MEDIA_BUCKET` binding.
 * @param key The key of the object to delete
 */
export const deleteS3Object = async (key: string): Promise<void> => {
  await requireMediaBucket().delete(key);
};

const storageLog = createLogger("image-storage");

/**
 * Best-effort R2 cleanup for rows already removed from the DB. A failed object
 * delete only strands bytes in the bucket — never fail the mutation over it.
 *
 * Callers drain keys here after their transaction commits: repos hand reaped
 * keys up (`detachImagesFromEntity`) rather than deleting objects mid-write.
 */
export const deleteStoredObjects = async (
  keys: readonly string[],
  deleteObject: (key: string) => Promise<void> = deleteS3Object,
): Promise<void> => {
  for (const key of keys) {
    try {
      await deleteObject(key);
    } catch (error) {
      // SILENT: see the function doc above — best-effort R2 cleanup for a row
      // already removed from the DB; a failed delete only strands bytes.
      storageLog.error("Error deleting image from R2", { error });
    }
  }
};

/** Read a raw R2 object body from `env.MEDIA_BUCKET` (for streaming `env.IMAGES`). */
export const getMediaObject = async (
  key: string,
): Promise<R2ObjectBody | null> => requireMediaBucket().get(key);

/** Read an R2 object through the native `MEDIA_BUCKET` binding. Deliberately used
 * only by explicit verification/import workflows; normal entity reads must not fetch storage. */
export const getS3Object = async (key: string): Promise<Response> => {
  const object = await requireMediaBucket().get(key);
  if (!object) return new Response(null, { status: 404 });
  // SAFETY: workerd R2ObjectBody.body is a standard runtime ReadableStream accepted by Response.
  return new Response(object.body as unknown as ReadableStream<Uint8Array>, {
    status: 200,
    headers: objectHeaders({
      httpMetadata: object.httpMetadata,
      httpEtag: object.httpEtag,
      size: object.size,
    }),
  });
};

/**
 * Read only the leading `maxBytes` of an R2 object via a native Range read.
 * Used by metadata extraction, which only ever needs a container's header —
 * never a full-object fetch for something that may be many megabytes of
 * pixel data.
 */
export const getS3ObjectRange = async (
  key: string,
  maxBytes: number,
): Promise<Response> => {
  const object = await requireMediaBucket().get(key, {
    range: { offset: 0, length: maxBytes },
  });
  if (!object) return new Response(null, { status: 404 });
  const isPartial = object.size > maxBytes;
  // SAFETY: workerd R2ObjectBody.body is a standard runtime ReadableStream accepted by Response.
  return new Response(object.body as unknown as ReadableStream<Uint8Array>, {
    status: isPartial ? 206 : 200,
    headers: objectHeaders({
      httpMetadata: object.httpMetadata,
      httpEtag: object.httpEtag,
      size: object.size,
      range: isPartial
        ? { offset: 0, length: Math.min(maxBytes, object.size) }
        : undefined,
    }),
  });
};

/**
 * Upload a file directly to R2 storage via the native `MEDIA_BUCKET` binding.
 * Use this for importing images from external URLs where client grants aren't needed.
 */
export const uploadToS3 = async (params: {
  key: string;
  body: Buffer | Uint8Array;
  contentType: string;
}): Promise<void> => {
  const bytes =
    params.body instanceof Uint8Array
      ? new Uint8Array(
          params.body.buffer,
          params.body.byteOffset,
          params.body.byteLength,
        )
      : new Uint8Array(params.body);
  await requireMediaBucket().put(params.key, bytes, {
    httpMetadata: {
      contentType: params.contentType,
      cacheControl: cacheControlForObjectKey(params.key, env.R2_KEY_PREFIX),
    },
  });
};

interface FetchAndStoreResult {
  key: string;
  url: string;
  contentType: string;
  size: number;
}

/**
 * Fetch an image from an external URL and store it in our R2 bucket.
 *
 * @param sourceUrl - The external URL to fetch the image from
 * @param filenamePrefix - Prefix for the generated filename (e.g., "upc-123456789012")
 * @returns Object with key, url, contentType, and size, or null on failure
 */
export const fetchAndStoreImage = async (
  sourceUrl: string,
  filenamePrefix: string,
): Promise<FetchAndStoreResult | null> => {
  try {
    const response = await fetchExternalResponse(sourceUrl);

    if (!response.ok) {
      log.error(
        `Failed to fetch image from ${sanitizeExternalUrl(sourceUrl)}: ${response.status} ${response.statusText}`,
      );
      return null;
    }

    // Get content type and validate it's an image
    const contentType = assertResponseContentType(
      response,
      ALLOWED_IMAGE_TYPES,
    );

    // Read the image data, enforcing the byte cap during the stream.
    const buffer = Buffer.from(
      await readResponseWithLimit(response, MAX_EXTERNAL_IMAGE_BYTES),
    );
    const size = buffer.length;

    if (size === 0) {
      log.error(`Empty image from ${sanitizeExternalUrl(sourceUrl)}`);
      return null;
    }

    const extension = contentTypeToExtension(contentType);
    const filename = `${filenamePrefix}.${extension}`;
    const key = generateImageKey(filename);

    await uploadToS3({
      key,
      body: buffer,
      contentType,
    });

    const url = getR2PublicUrl(key);

    return {
      key,
      url,
      contentType,
      size,
    };
  } catch (error) {
    if (
      error instanceof Error &&
      (error.name === "AbortError" || error.name === "TimeoutError")
    ) {
      log.error(
        `Timeout fetching image from ${sanitizeExternalUrl(sourceUrl)}`,
      );
      return null;
    }
    // The size-cap rejection is a typed AppError. Re-throw it so the
    // oversized-payload case surfaces as a real error rather than being masked as
    // a generic null import failure — createAppError already logged + annotated.
    if (error instanceof AppError) {
      throw error;
    }
    if (error instanceof ExternalFetchError) {
      throw createAppError("IMAGE_IMPORT_FAILED", error.message, error);
    }
    log.error("Error importing image", { error });
    return null;
  }
};
