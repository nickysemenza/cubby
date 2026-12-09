import {
  readResponseWithLimit,
  fetchExternalResponse,
} from "@cubby/shared/external-fetch";
import { createLogger } from "@cubby/worker-tracing";

import { getImages } from "~/server/cf-env";
import { getMediaObject, getS3Object } from "~/server/clients/s3";
import { mediaWasm } from "~/server/wasm-media";

const log = createLogger("image-analysis-rendition");

const RENDITION_ERROR_BODY_CHARS = 500;

/** Cloudflare Images binding input ceiling (20 MB), below Cubby's 50 MiB upload cap. */
export const MAX_IMAGES_BINDING_INPUT_BYTES = 20 * 1024 * 1024;
const ANALYSIS_JPEG_QUALITY = 85;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** The in-process PNG fallback copies its source into WASM; matches the Rust bound. */
const MAX_ANALYSIS_FALLBACK_SOURCE_BYTES = 16 * 1024 * 1024;

/**
 * The analysis JPEG for a PNG the image edge refuses to decode, bounded by
 * `maxEdge` on both axes and by `maxBytes`.
 */
function prepareAnalysisPng(
  bytes: Uint8Array,
  maxEdge: number,
  maxBytes: number,
): Uint8Array {
  try {
    return mediaWasm.prepare_analysis_png(bytes, maxEdge, maxBytes);
  } catch (error) {
    // Rust Result::Err(String) is a JS string. Traps and host failures propagate.
    if (typeof error === "string") throw new Error(error, { cause: error });
    throw error;
  }
}

function imagesErrorSummary(error: unknown): string {
  const code =
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "number"
      ? `code ${error.code}: `
      : "";
  const message =
    error instanceof Error ? error.message : String(error ?? "unknown error");
  return `${code}${message.slice(0, RENDITION_ERROR_BODY_CHARS)}`;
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
  if (!PNG_SIGNATURE.every((value, index) => bytes[index] === value)) {
    return null;
  }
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
  if (images && input.sourceKey) {
    const readMedia = input.readMediaObject ?? getMediaObject;
    const readStored = input.readStoredObject ?? getS3Object;
    const object = await readMedia(input.sourceKey);
    if (!object) {
      throw new Error(`Analysis source object not found: ${input.sourceKey}`);
    }
    if (object.size <= MAX_IMAGES_BINDING_INPUT_BYTES) {
      try {
        const transformed = await images
          .input(object.body)
          .transform({
            width: input.maxEdge,
            height: input.maxEdge,
            fit: "scale-down",
          })
          .output({
            format: "image/jpeg",
            quality: ANALYSIS_JPEG_QUALITY,
          });
        // SAFETY: workerd ImagesTransformationResult.response() returns a standard Response.
        const response = transformed.response() as unknown as Response;
        if (!response.ok) {
          throw new Error(
            `Cloudflare Images binding returned HTTP ${response.status}`,
          );
        }
        return await readResponseWithLimit(response, maxBytes);
      } catch (error) {
        const failure = new Error(
          `Analysis rendition via IMAGES binding failed (${imagesErrorSummary(error)})`,
          { cause: error },
        );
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
          error: failure.message,
        });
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
  const body = await response.text().catch(() => "");
  const refusal = new Error(
    `Analysis rendition fetch failed: HTTP ${response.status} ${response.statusText}`.trimEnd() +
      (body ? `: ${body.slice(0, RENDITION_ERROR_BODY_CHARS)}` : ""),
  );
  if (response.status !== 422) throw refusal;
  const original = await fetchExternalResponse(input.sourceUrl, { fetcher });
  if (!original.ok) throw refusal;
  const bytes = await readResponseWithLimit(
    original,
    MAX_ANALYSIS_FALLBACK_SOURCE_BYTES,
  );
  if (!PNG_SIGNATURE.every((value, index) => bytes[index] === value))
    throw refusal;
  try {
    return prepareAnalysisPng(bytes, input.maxEdge, maxBytes);
  } catch (error) {
    throw new Error(`${refusal.message}; in-process PNG normalization failed`, {
      cause: error,
    });
  }
}
