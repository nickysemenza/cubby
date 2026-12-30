/**
 * Browser-side image downscaling for cookbook vision triage (`recipe.cookbookDecide`).
 *
 * Vision classifiers (`CHAT_CLASSIFIER_MODEL`, `FAST_VISION_DECISION_MODEL`,
 * `VISION_DECISION_MODEL`) enforce a 4 MiB / 16 MP decoded image limit and bill
 * tokens proportionally to image dimensions. EPUBs routinely embed 5–12 MiB
 * print-resolution photos, which both tripped the 4 MiB validation cap and
 * burned ~3.5K vision tokens per image.
 *
 * Downscaling to <= 1024px JPEG before `triage_image` keeps classification
 * accuracy intact while shrinking RPC payloads and vision tokens dramatically,
 * without touching the original full-resolution archive bytes uploaded to R2.
 */

const TRIAGE_MAX_EDGE_PX = 1024;
const TRIAGE_MAX_BYTES = Math.floor(3.5 * 1024 * 1024);
const TRIAGE_PASSTHROUGH_MAX_BYTES = 180 * 1024;

const SUPPORTED_VISION_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
]);

const ENCODE_LADDER: readonly { maxEdge: number; quality: number }[] = [
  { maxEdge: TRIAGE_MAX_EDGE_PX, quality: 0.82 },
  { maxEdge: 768, quality: 0.72 },
  { maxEdge: 512, quality: 0.6 },
];

function canonicalMime(mime: string): string {
  const lowered = mime.trim().toLowerCase();
  return lowered === "image/jpg" ? "image/jpeg" : lowered;
}

async function renderScaledJpeg(
  bitmap: ImageBitmap,
  maxEdge: number,
  quality: number,
): Promise<Uint8Array | null> {
  const longest = Math.max(bitmap.width, bitmap.height);
  const scale = longest > maxEdge ? maxEdge / longest : 1;
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));

  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0, width, height);
    const blob = await canvas.convertToBlob({
      type: "image/jpeg",
      quality,
    });
    return new Uint8Array(await blob.arrayBuffer());
  }

  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0, width, height);
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, "image/jpeg", quality);
    });
    if (!blob) return null;
    return new Uint8Array(await blob.arrayBuffer());
  }

  return null;
}

/** Validate an image at the RPC boundary without copying its bytes. */
export function triageImagePayload(bytes: Uint8Array, mime: string) {
  const normalized = canonicalMime(mime);
  return bytes.byteLength > 0 &&
    bytes.byteLength <= TRIAGE_MAX_BYTES &&
    SUPPORTED_VISION_MIMES.has(normalized)
    ? { bytes, mime: normalized }
    : null;
}

/**
 * Prepare raw archive image bytes for vision triage without mutating the caller's
 * buffer. Returns a <= 3.5 MiB JPEG/PNG/WebP, or null for metadata-only triage.
 */
export async function prepareImageForTriage(
  bytes: Uint8Array,
  mime: string,
): Promise<{ bytes: Uint8Array; mime: string } | null> {
  const normalized = canonicalMime(mime);
  if (bytes.byteLength === 0) return null;
  const fallback = triageImagePayload(bytes, normalized);
  // Non-browser environments (SSR / jsdom unit tests) have no bitmap decoder.
  if (typeof createImageBitmap !== "function") {
    return fallback;
  }

  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  const blob = new Blob([copy], {
    type: normalized || "application/octet-stream",
  });

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    return fallback;
  }

  try {
    const alreadyCompact =
      SUPPORTED_VISION_MIMES.has(normalized) &&
      bytes.byteLength <= TRIAGE_PASSTHROUGH_MAX_BYTES &&
      bitmap.width <= TRIAGE_MAX_EDGE_PX &&
      bitmap.height <= TRIAGE_MAX_EDGE_PX;
    if (alreadyCompact) {
      return fallback;
    }

    for (const rung of ENCODE_LADDER) {
      const encoded = await renderScaledJpeg(
        bitmap,
        rung.maxEdge,
        rung.quality,
      );
      if (!encoded) break;
      if (encoded.byteLength > 0 && encoded.byteLength <= TRIAGE_MAX_BYTES) {
        return { bytes: encoded, mime: "image/jpeg" };
      }
    }

    return fallback;
  } catch {
    return fallback;
  } finally {
    bitmap.close();
  }
}
