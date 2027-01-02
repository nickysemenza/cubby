import { getImages } from "~/server/cf-env";
import { getMediaObject, getS3Object } from "~/server/clients/s3";
import {
  readResponseWithLimit,
  fetchExternalResponse,
} from "~/server/external-fetch";
import { createLogger } from "~/server/observability/log";
import { mediaWasm } from "~/server/wasm-media";

const log = createLogger("image-analysis-rendition");

const RENDITION_ERROR_BODY_CHARS = 500;
/** An error body is read only this far: a refusal page never buffers whole. */
const RENDITION_ERROR_BODY_BYTES = 4 * 1024;

/** Cloudflare Images binding input ceiling (20 MB), below Cubby's 50 MiB upload cap. */
export const MAX_IMAGES_BINDING_INPUT_BYTES = 20 * 1024 * 1024;
const ANALYSIS_JPEG_QUALITY = 85;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** The in-process PNG fallback copies its source into WASM; matches the Rust bound. */
const MAX_ANALYSIS_FALLBACK_SOURCE_BYTES = 16 * 1024 * 1024;
/** `MAX_ANALYSIS_EDGE` in `crates/cubby-media/src/model_image.rs`. */
const MAX_ANALYSIS_FALLBACK_EDGE = 16_384;
/** `MAX_DECODED`: an interlaced PNG decodes whole frames within it. */
const MAX_ANALYSIS_FALLBACK_DECODED_BYTES = 24 * 1024 * 1024;

/**
 * Whether the Rust fallback would refuse this PNG for its dimensions, read
 * from the IHDR chunk before the bytes are copied into WASM: linear memory
 * grows to its high-water mark and never shrinks for the isolate's life, so
 * an oversized source must not reach it (#5075). Non-PNG bytes return false
 * and are refused by the signature check instead.
 */
function pngExceedsAnalysisBudget(bytes: Uint8Array): boolean {
  // Signature (8), IHDR length and type (8), width, height, depth, color,
  // compression, filter, interlace.
  if (bytes.byteLength < 29) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  const interlaced = bytes[28] === 1;
  if (width > MAX_ANALYSIS_FALLBACK_EDGE || height > MAX_ANALYSIS_FALLBACK_EDGE)
    return true;
  // normalize_to_color8 preserves grayscale and RGB. A palette or tRNS
  // can add alpha, so reject only when the minimum channel count is too
  // large. Rust checks the exact output size after reading all chunks.
  const color = bytes[25];
  const channels = color === 6 ? 4 : color === 4 ? 2 : color === 0 ? 1 : 3;
  return (
    interlaced &&
    width * height * channels > MAX_ANALYSIS_FALLBACK_DECODED_BYTES
  );
}

const isPng = (bytes: Uint8Array) =>
  PNG_SIGNATURE.every((value, index) => bytes[index] === value);

/** At most `RENDITION_ERROR_BODY_BYTES` of a refusal's body, as text. */
async function boundedErrorBody(response: Response): Promise<string> {
  try {
    return new TextDecoder().decode(
      await readResponseWithLimit(response, RENDITION_ERROR_BODY_BYTES),
    );
  } catch {
    // SILENT: an oversized or broken error body only loses its diagnostic
    // text; `readResponseWithLimit` already cancelled the stream.
    return "";
  }
}

/**
 * The analysis JPEG for a PNG the image edge refuses to decode, bounded by
 * `maxEdge` on both axes and by `maxBytes`.
 */
function prepareAnalysisPng(
  bytes: Uint8Array,
  maxEdge: number,
  maxBytes: number,
): Uint8Array {
  if (pngExceedsAnalysisBudget(bytes))
    throw new Error("PNG exceeds analysis dimension budget");
  try {
    return mediaWasm.prepare_analysis_png(bytes, maxEdge, maxBytes);
  } catch (error) {
    // Rust Result::Err(String) is a JS string. Traps and host failures propagate.
    if (typeof error === "string") throw new Error(error, { cause: error });
    throw error;
  }
}

const IMAGES_BINDING_DISABLE_COOLDOWN_MS = 15 * 60_000;
const disabledImagesBindings = new WeakMap<
  object,
  { untilMs: number; reason: string }
>();

function imagesErrorCode(error: unknown): number | null {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "number"
  ) {
    return error.code;
  }
  return null;
}

function imagesErrorSummary(error: unknown): string {
  const code = imagesErrorCode(error);
  const codePrefix = code !== null ? `code ${code}: ` : "";
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof error === "object" &&
          error !== null &&
          "message" in error &&
          typeof error.message === "string"
        ? error.message
        : String(error ?? "unknown error");
  const message = rawMessage.trim() || "unknown error";
  return `${codePrefix}${message.slice(0, RENDITION_ERROR_BODY_CHARS)}`;
}

function isPermanentImagesBindingError(summary: string): boolean {
  return (
    /images binding is not available using legacy billing/iu.test(summary) ||
    /images binding.*(?:not available|disabled|not enabled)/iu.test(summary)
  );
}

/**
 * Normalize a stored PNG that `env.IMAGES` refused in-process. Returns `null`
 * when the original is unreadable or not a PNG, so the caller can fall through
 * to the edge HTTP transform path.
 */
async function normalizePngFallbackFromStorage(input: {
  sourceKey: string;
  maxEdge: number;
  maxBytes: number;
  readObject: typeof getS3Object;
  cause: Error;
}): Promise<Uint8Array | null> {
  const original = await input.readObject(input.sourceKey);
  if (!original.ok) {
    await original.body?.cancel().catch(() => undefined);
    return null;
  }
  const bytes = await readResponseWithLimit(
    original,
    MAX_ANALYSIS_FALLBACK_SOURCE_BYTES,
  );
  if (!isPng(bytes)) return null;
  try {
    return prepareAnalysisPng(bytes, input.maxEdge, input.maxBytes);
  } catch (error) {
    throw new Error(
      `${input.cause.message}; in-process PNG normalization failed`,
      { cause: error },
    );
  }
}

/**
 * Produce a bounded, orientation-normalized JPEG rendition for cloud vision
 * analysis.
 *
 * When `env.IMAGES` is bound and `sourceKey` is within the 20 MB binding input
 * limit, streams directly from `MEDIA_BUCKET` into `env.IMAGES.input(...)` —
 * avoiding an outbound `/cdn-cgi/image` self-fetch. Falls back to the HTTP
 * rendition path when the binding is absent (offline dev/tests), when an
 * original exceeds 20 MB, or when the binding fails on a non-PNG source, and
 * keeps in-process Rust/WASM PNG normalization for damaged PNGs that
 * Cloudflare Images refuses.
 */
/** Scale down an R2 image stream via the Cloudflare Images binding into a JPEG Response. */
export async function transformImageBindingToJpeg(
  images: Env["IMAGES"],
  body: Parameters<Env["IMAGES"]["input"]>[0],
  options: { readonly maxEdge: number; readonly quality: number },
): Promise<Response> {
  const transformed = await images
    .input(body)
    .transform({
      width: options.maxEdge,
      height: options.maxEdge,
      fit: "scale-down",
    })
    .output({
      format: "image/jpeg",
      quality: options.quality,
    });
  return transformed.response();
}

export async function fetchAnalysisRendition(input: {
  sourceUrl: string;
  renditionUrl: string;
  sourceKey?: string;
  maxEdge: number;
  maxBytes: number;
  fetcher?: typeof fetch;
  images?: Env["IMAGES"];
  readMediaObject?: typeof getMediaObject;
  readStoredObject?: typeof getS3Object;
}): Promise<Uint8Array> {
  const { fetcher, maxBytes } = input;
  const images = input.images ?? (fetcher ? undefined : getImages());
  const disabled = images ? disabledImagesBindings.get(images) : undefined;
  const imagesActive =
    images !== undefined && (!disabled || Date.now() >= disabled.untilMs);
  if (images && imagesActive && input.sourceKey) {
    if (disabled) disabledImagesBindings.delete(images);
    const readMedia = input.readMediaObject ?? getMediaObject;
    const readStored = input.readStoredObject ?? getS3Object;
    const object = await readMedia(input.sourceKey);
    if (!object) {
      throw new Error(`Analysis source object not found: ${input.sourceKey}`);
    }
    if (object.size <= MAX_IMAGES_BINDING_INPUT_BYTES) {
      try {
        const response = await transformImageBindingToJpeg(
          images,
          object.body,
          {
            maxEdge: input.maxEdge,
            quality: ANALYSIS_JPEG_QUALITY,
          },
        );
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error(
            `Cloudflare Images binding returned HTTP ${response.status}`,
          );
        }
        return await readResponseWithLimit(response, maxBytes);
      } catch (error) {
        // A refused input may leave the R2 stream unread; release it before
        // the fallback reads the original again.
        await object.body.cancel().catch(() => undefined);
        const errorCode = imagesErrorCode(error);
        const errorSummary = imagesErrorSummary(error);
        const failure = new Error(
          `Analysis rendition via IMAGES binding failed (${errorSummary})`,
          { cause: error },
        );
        const permanent = isPermanentImagesBindingError(errorSummary);
        // A billing/entitlement refusal says nothing about the encoding. Trip
        // the per-isolate circuit breaker and try the edge before buffering an
        // original. Its 422 path still repairs damaged PNGs.
        if (permanent) {
          disabledImagesBindings.set(images, {
            untilMs: Date.now() + IMAGES_BINDING_DISABLE_COOLDOWN_MS,
            reason: errorSummary,
          });
          log.warn(
            "IMAGES binding unavailable; disabling for isolate cooldown",
            {
              sourceKey: input.sourceKey,
              error: failure,
              errorDetail: errorSummary,
              ...(errorCode !== null ? { errorCode } : {}),
              cooldownMs: IMAGES_BINDING_DISABLE_COOLDOWN_MS,
            },
          );
        } else {
          const normalized = await normalizePngFallbackFromStorage({
            sourceKey: input.sourceKey,
            maxEdge: input.maxEdge,
            maxBytes,
            readObject: readStored,
            cause: failure,
          });
          if (normalized) return normalized;
          // A transient binding failure on a non-PNG falls through to the edge
          // HTTP transform path below.
          log.warn("IMAGES binding failed; using edge rendition fallback", {
            sourceKey: input.sourceKey,
            error: failure,
            errorDetail: errorSummary,
            ...(errorCode !== null ? { errorCode } : {}),
          });
        }
      }
    } else {
      // Original exceeds the 20 MB IMAGES binding limit; cancel the R2 stream
      // and fall through to the edge HTTP transform path.
      await object.body.cancel().catch(() => undefined);
    }
  }

  const response = await fetchExternalResponse(input.renditionUrl, {
    fetcher,
  });
  if (response.ok) return await readResponseWithLimit(response, maxBytes);
  const body = await boundedErrorBody(response);
  const refusal = new Error(
    `Analysis rendition fetch failed: HTTP ${response.status} ${response.statusText}`.trimEnd() +
      (body ? `: ${body.slice(0, RENDITION_ERROR_BODY_CHARS)}` : ""),
  );
  if (response.status !== 422) throw refusal;
  const original = await fetchExternalResponse(input.sourceUrl, { fetcher });
  if (!original.ok) {
    await original.body?.cancel().catch(() => undefined);
    throw refusal;
  }
  const bytes = await readResponseWithLimit(
    original,
    MAX_ANALYSIS_FALLBACK_SOURCE_BYTES,
  );
  if (!isPng(bytes)) throw refusal;
  try {
    return prepareAnalysisPng(bytes, input.maxEdge, maxBytes);
  } catch (error) {
    throw new Error(`${refusal.message}; in-process PNG normalization failed`, {
      cause: error,
    });
  }
}
