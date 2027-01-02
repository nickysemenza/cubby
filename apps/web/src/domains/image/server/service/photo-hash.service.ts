import type { ImageId } from "@cubby/schemas/identifiers";

import {
  MAX_IMAGES_BINDING_INPUT_BYTES,
  transformImageBindingToJpeg,
} from "~/domains/image/server/repo/analysis-rendition";
import { setImagePerceptualHashIfMissing } from "~/domains/image/server/repo/image";
import { getImages } from "~/server/cf-env";
import { getMediaObject, getS3Object } from "~/server/clients/s3";
import type { Database } from "~/server/db";
import { readResponseWithLimit } from "~/server/external-fetch";
import { createLogger } from "~/server/observability/log";
import { mediaWasm } from "~/server/wasm-media";

const log = createLogger("image-photo-hash");

/**
 * Matches Apple's `ImageTransform.hashSource` (`width=256,height=256,quality=80,
 * format=jpeg,fit=scale-down`) so Worker hashes calibrate against Apple's
 * repair path over the exact same transform geometry and JPEG quality.
 */
export const PHOTO_HASH_TRANSFORM_EDGE = 256;
export const PHOTO_HASH_TRANSFORM_QUALITY = 80;

/** A 256×256 q80 JPEG is typically 5–40 KiB; cap response buffering strictly. */
export const PHOTO_HASH_TRANSFORM_MAX_OUTPUT_BYTES = 512 * 1024;

/** Matches `MAX_HASH_SOURCE` in `crates/cubby-media/src/photo_hash.rs` (6 MiB). */
export const PHOTO_HASH_MAX_RAW_FALLBACK_BYTES = 6 * 1024 * 1024;

const PERCEPTUAL_HASH_RE = /^[0-9a-f]{16}$/;

/** Codecs decoded natively by `cubby-media::photo_hash` without `env.IMAGES`. */
const RAW_FALLBACK_CONTENT_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
]);

const IMAGES_BINDING_DISABLE_COOLDOWN_MS = 15 * 60_000;
const disabledImagesBindings = new WeakMap<
  object,
  { untilMs: number; reason: string }
>();

interface WorkerPhotoHashResult {
  readonly hash: string;
  readonly algorithmRevision: number;
}

type WorkerPhotoHashSourceKind = "images_binding" | "raw_fallback";

interface WorkerPhotoHashComputed extends WorkerPhotoHashResult {
  readonly source: WorkerPhotoHashSourceKind;
}

interface PhotoHashParityMeasurement {
  readonly workerHash: string;
  readonly storedPerceptualHash: string;
  readonly algorithmRevision: number;
  readonly hammingDistance: number;
  readonly source: WorkerPhotoHashSourceKind;
}

type BackfillPhotoHashResult =
  | {
      readonly status: "persisted";
      readonly hash: string;
      readonly source: WorkerPhotoHashSourceKind;
    }
  | { readonly status: "already_present"; readonly hash: string | null }
  | { readonly status: "skipped" }
  | { readonly status: "failed" };

type PerceptualHashFn = (bytes: Uint8Array) => WorkerPhotoHashResult;

type ImagesBinding = ReturnType<typeof getImages>;

interface WorkerPhotoHashPorts {
  readonly images?: ImagesBinding;
  readonly getImages: typeof getImages;
  readonly readMediaObject: typeof getMediaObject;
  readonly readStoredObject: typeof getS3Object;
  readonly hashBytes?: PerceptualHashFn;
  readonly setImagePerceptualHashIfMissing: typeof setImagePerceptualHashIfMissing;
}

const productionWorkerPhotoHashPorts: WorkerPhotoHashPorts = {
  getImages,
  readMediaObject: getMediaObject,
  readStoredObject: getS3Object,
  setImagePerceptualHashIfMissing,
};

const defaultPerceptualHashFn: PerceptualHashFn = (bytes) =>
  mediaWasm.perceptual_hash_image_bytes(bytes);

function normalizeMimeType(value: string): string {
  return value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function imagesErrorSummary(error: unknown): string {
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof error === "object" &&
          error !== null &&
          "message" in error &&
          typeof error.message === "string"
        ? error.message
        : String(error ?? "unknown error");
  return rawMessage.trim().slice(0, 300) || "unknown error";
}

function isPermanentImagesBindingError(summary: string): boolean {
  return (
    /images binding is not available using legacy billing/iu.test(summary) ||
    /images binding.*(?:not available|disabled|not enabled)/iu.test(summary)
  );
}

function activeImagesBinding(
  ports: Pick<WorkerPhotoHashPorts, "images" | "getImages">,
): ImagesBinding {
  const images = ports.images ?? ports.getImages();
  if (!images) return undefined;
  const disabled = disabledImagesBindings.get(images);
  if (disabled && Date.now() < disabled.untilMs) return undefined;
  if (disabled) disabledImagesBindings.delete(images);
  return images;
}

function parsedContentLength(response: Response): number | undefined {
  const raw = response.headers.get("content-length");
  if (raw === null) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

/**
 * Compute the 64-bit Hamming distance (0..64) between two 16-character
 * lowercase hexadecimal perceptual hashes. Returns `null` if either input is
 * not a valid canonical 16-char lowercase hex hash.
 */
export function photoHashHammingDistance(
  left: string,
  right: string,
): number | null {
  if (!PERCEPTUAL_HASH_RE.test(left) || !PERCEPTUAL_HASH_RE.test(right)) {
    return null;
  }
  let xor = BigInt(`0x${left}`) ^ BigInt(`0x${right}`);
  let distance = 0;
  while (xor !== 0n) {
    xor &= xor - 1n;
    distance += 1;
  }
  return distance;
}

/**
 * Compute a rev-1 64-bit perceptual hash from bounded JPEG/PNG/WebP/GIF bytes
 * using `cubby-media` WASM (lazily loaded on first call). Returns `null`
 * cleanly on empty, oversized (>6 MiB), unsupported (e.g. HEIC/AVIF), corrupt,
 * or pixel-budget-exceeding inputs without throwing.
 */
export async function computeWorkerPhotoHash(
  bytes: Uint8Array,
  hashFn?: PerceptualHashFn,
): Promise<WorkerPhotoHashResult | null> {
  if (
    bytes.byteLength === 0 ||
    bytes.byteLength > PHOTO_HASH_MAX_RAW_FALLBACK_BYTES
  ) {
    return null;
  }
  try {
    const compute = hashFn ?? defaultPerceptualHashFn;
    const result = compute(bytes);
    if (!PERCEPTUAL_HASH_RE.test(result.hash)) {
      log.warn("perceptual hash output failed format validation", {
        length: result.hash.length,
      });
      return null;
    }
    return {
      hash: result.hash,
      algorithmRevision: result.algorithmRevision,
    };
  } catch (error) {
    log.warn("perceptual hash decode failed", {
      byteLength: bytes.byteLength,
      error: error instanceof Error ? error : String(error),
    });
    return null;
  }
}

type BindingRenditionAttempt =
  | { readonly outcome: "ok"; readonly bytes: Uint8Array }
  | { readonly outcome: "missing" | "oversized" | "fallback" };

async function tryImagesBindingHashSource(
  images: Env["IMAGES"],
  key: string,
  readMediaObject: typeof getMediaObject,
): Promise<BindingRenditionAttempt> {
  const object = await readMediaObject(key);
  if (!object) return { outcome: "missing" };
  if (object.size > MAX_IMAGES_BINDING_INPUT_BYTES) {
    // SILENT: releasing an unread R2 stream prevents resource leakage.
    await object.body.cancel().catch(() => undefined);
    return { outcome: "oversized" };
  }
  try {
    const response = await transformImageBindingToJpeg(images, object.body, {
      maxEdge: PHOTO_HASH_TRANSFORM_EDGE,
      quality: PHOTO_HASH_TRANSFORM_QUALITY,
    });
    if (!response.ok) {
      // SILENT: discard body of non-2xx transform refusal before fallback.
      await response.body?.cancel().catch(() => undefined);
      log.warn("IMAGES binding returned non-OK for photo hash transform", {
        key,
        status: response.status,
      });
      return { outcome: "fallback" };
    }
    const bytes = await readResponseWithLimit(
      response,
      PHOTO_HASH_TRANSFORM_MAX_OUTPUT_BYTES,
    );
    return { outcome: "ok", bytes };
  } catch (error) {
    // SILENT: a refused transform may leave the R2 body unread; release it.
    await object.body.cancel().catch(() => undefined);
    const summary = imagesErrorSummary(error);
    if (isPermanentImagesBindingError(summary)) {
      disabledImagesBindings.set(images, {
        untilMs: Date.now() + IMAGES_BINDING_DISABLE_COOLDOWN_MS,
        reason: summary,
      });
    }
    log.warn("IMAGES binding photo hash transform failed; falling back", {
      key,
      errorDetail: summary,
    });
    return { outcome: "fallback" };
  }
}

async function readBoundedRawFallbackBytes(
  key: string,
  mimeType: string,
  readStoredObject: typeof getS3Object,
): Promise<Uint8Array | null> {
  if (!RAW_FALLBACK_CONTENT_TYPES.has(mimeType)) return null;
  const response = await readStoredObject(key);
  if (!response.ok) {
    // SILENT: discard non-OK response body cleanly.
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  const declaredSize = parsedContentLength(response);
  if (
    declaredSize !== undefined &&
    declaredSize > PHOTO_HASH_MAX_RAW_FALLBACK_BYTES
  ) {
    // SILENT: reject oversized original before buffering into isolate memory.
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  try {
    return await readResponseWithLimit(
      response,
      PHOTO_HASH_MAX_RAW_FALLBACK_BYTES,
    );
  } catch (error) {
    log.warn("raw photo hash fallback read exceeded budget or failed", {
      key,
      error: error instanceof Error ? error : String(error),
    });
    return null;
  }
}

/**
 * Compute a Worker perceptual hash for an R2-stored image key without writing
 * to the database. Prefers the 256 px JPEG Cloudflare Images binding transform
 * (`width=256,height=256,fit=scale-down,quality=80`), falling back to bounded
 * raw R2 bytes (<= 6 MiB) for JPEG/PNG/WebP/GIF when `env.IMAGES` is
 * unavailable. Returns `null` cleanly when the object is unsupported, missing,
 * oversized, or unreadable.
 */
export async function computeWorkerPhotoHashForSource(
  source: { readonly key: string; readonly contentType: string },
  overrides: Partial<WorkerPhotoHashPorts> = {},
): Promise<WorkerPhotoHashComputed | null> {
  const mimeType = normalizeMimeType(source.contentType);
  if (!mimeType.startsWith("image/")) return null;
  const ports: WorkerPhotoHashPorts = {
    ...productionWorkerPhotoHashPorts,
    ...overrides,
  };

  const images = activeImagesBinding(ports);
  if (images) {
    const attempt = await tryImagesBindingHashSource(
      images,
      source.key,
      ports.readMediaObject,
    );
    if (attempt.outcome === "ok") {
      const hashed = await computeWorkerPhotoHash(
        attempt.bytes,
        ports.hashBytes,
      );
      return hashed ? { ...hashed, source: "images_binding" } : null;
    }
    if (attempt.outcome === "missing" || attempt.outcome === "oversized") {
      return null;
    }
  }

  const rawBytes = await readBoundedRawFallbackBytes(
    source.key,
    mimeType,
    ports.readStoredObject,
  );
  if (!rawBytes) return null;
  const hashed = await computeWorkerPhotoHash(rawBytes, ports.hashBytes);
  return hashed ? { ...hashed, source: "raw_fallback" } : null;
}

/**
 * Read-only parity measurement helper for calibrating Worker 256 px JPEG
 * hashes against existing client-supplied (Apple CoreGraphics) hashes without
 * modifying any stored database row.
 */
export async function measurePhotoHashParity(
  source: {
    readonly key: string;
    readonly contentType: string;
    readonly storedPerceptualHash: string;
  },
  overrides: Partial<WorkerPhotoHashPorts> = {},
): Promise<PhotoHashParityMeasurement | null> {
  if (!PERCEPTUAL_HASH_RE.test(source.storedPerceptualHash)) return null;
  const computed = await computeWorkerPhotoHashForSource(source, overrides);
  if (!computed) return null;
  const hammingDistance = photoHashHammingDistance(
    computed.hash,
    source.storedPerceptualHash,
  );
  if (hammingDistance === null) return null;
  return {
    workerHash: computed.hash,
    storedPerceptualHash: source.storedPerceptualHash,
    algorithmRevision: computed.algorithmRevision,
    hammingDistance,
    source: computed.source,
  };
}

/**
 * Best-effort post-upload perceptual hash backfill for one `Image` row.
 * Never throws and never overwrites an existing `perceptualHash` (guarded both
 * before I/O when `target.perceptualHash` is known and at the SQL `UPDATE ...
 * WHERE "perceptualHash" IS NULL` boundary).
 */
export async function backfillMissingPhotoHash(
  db: Database,
  target: {
    readonly id: ImageId;
    readonly key: string;
    readonly contentType: string;
    readonly perceptualHash?: string | null;
  },
  overrides: Partial<WorkerPhotoHashPorts> = {},
): Promise<BackfillPhotoHashResult> {
  if (target.perceptualHash != null) {
    return { status: "already_present", hash: target.perceptualHash };
  }
  const ports: WorkerPhotoHashPorts = {
    ...productionWorkerPhotoHashPorts,
    ...overrides,
  };
  try {
    const computed = await computeWorkerPhotoHashForSource(
      { key: target.key, contentType: target.contentType },
      ports,
    );
    if (!computed) return { status: "skipped" };
    const persisted = await ports.setImagePerceptualHashIfMissing(
      db,
      target.id,
      computed.hash,
    );
    return persisted
      ? { status: "persisted", hash: computed.hash, source: computed.source }
      : { status: "already_present", hash: null };
  } catch (error) {
    log.warn("post-upload photo hash backfill failed", {
      imageId: target.id,
      key: target.key,
      error: error instanceof Error ? error : String(error),
    });
    return { status: "failed" };
  }
}
