import type { ImageCaptureLocation } from "@cubby/schemas/image-capture-fields";
import type { ImageSightingCamera } from "@cubby/schemas/image-sighting-fields";

import { CLIENT_CLOCK_SKEW_MS } from "~/server/errors/app-error";
import { mediaWasm } from "~/server/wasm-media";

/**
 * Embedded EXIF/GPS metadata read directly from an image's leading bytes —
 * the in-memory, `Date`-typed shape `extractImageMetadata` returns. Cached on
 * `Image.embeddedMetadata` as `StoredImageEmbeddedMetadata`
 * (`@cubby/schemas/image`), whose `capturedAt` is an ISO string: jsonb has no
 * Date type, so `image-metadata-extraction.service.ts` converts at the
 * storage boundary.
 */
export interface ImageEmbeddedMetadata {
  capturedAt: Date | null;
  capturedAtOffsetMinutes: number | null;
  location: ImageCaptureLocation | null;
  camera: ImageSightingCamera | null;
  orientation: number | null;
}

/**
 * Extracts embedded EXIF/GPS metadata from an image's leading bytes via the
 * unified Rust Worker inspector (`inspect_image_bytes`). Never decodes pixels,
 * caps the inspected prefix to 4 MiB, and returns `null` rather than throwing
 * on unrecognized, missing, or malformed metadata.
 */
const MAX_METADATA_PREFIX_BYTES = 4 * 1024 * 1024;

export function extractImageMetadata(
  bytes: Uint8Array,
  contentType: string,
): ImageEmbeddedMetadata | null {
  try {
    const prefix =
      bytes.length > MAX_METADATA_PREFIX_BYTES
        ? bytes.subarray(0, MAX_METADATA_PREFIX_BYTES)
        : bytes;
    const inspected = mediaWasm.inspect_image_bytes(prefix, {
      declared_content_type: contentType,
      read_dimensions: false,
      probe_render: false,
      extract_metadata: true,
      check_blank_capture: false,
      max_captured_at_ms: Date.now() + CLIENT_CLOCK_SKEW_MS,
    });
    const meta = inspected.metadata;
    if (!meta) return null;
    const location: ImageCaptureLocation | null = meta.location
      ? meta.location.altitude !== undefined
        ? {
            lat: meta.location.lat,
            lng: meta.location.lng,
            altitude: meta.location.altitude,
          }
        : { lat: meta.location.lat, lng: meta.location.lng }
      : null;
    let camera: ImageSightingCamera | null = null;
    if (meta.camera) {
      const built: ImageSightingCamera = {};
      if (meta.camera.make) built.make = meta.camera.make;
      if (meta.camera.model) built.model = meta.camera.model;
      if (meta.camera.lens) built.lens = meta.camera.lens;
      if (meta.camera.software) built.software = meta.camera.software;
      camera = built;
    }
    return {
      capturedAt:
        meta.captured_at_ms != null ? new Date(meta.captured_at_ms) : null,
      capturedAtOffsetMinutes: meta.captured_at_offset_minutes ?? null,
      location,
      camera,
      orientation: meta.orientation ?? null,
    };
  } catch {
    // A truncated Range GET or unexpected container shape must never fail the
    // background task — treat it the same as "no metadata found".
    return null;
  }
}
