import { mediaWasm } from "~/server/wasm-media";

/**
 * Blank-page detection for browser captures: a retained PDF or PNG that holds
 * only an empty page. The answer is conservative; any byte shape this cannot
 * read is reported as `unknown` and keeps counting as a document.
 */
export type CaptureContent = "blank" | "content" | "unknown";

/** Captures above this size carry content; a blank page is a few KiB. */
export const BLANK_CAPTURE_MAX_BYTES = 512 * 1024;

/** Whether a capture's bytes hold anything beyond an empty page. */
export async function captureContent(
  bytes: Uint8Array,
  contentType: string,
): Promise<CaptureContent> {
  if (bytes.byteLength > BLANK_CAPTURE_MAX_BYTES) return "content";
  const inspected = mediaWasm.inspect_image_bytes(bytes, {
    declared_content_type: contentType,
    read_dimensions: false,
    probe_render: false,
    extract_metadata: false,
    check_blank_capture: true,
  });
  const result = inspected.capture_content;
  if (result === "blank" || result === "content" || result === "unknown") {
    return result;
  }
  return "unknown";
}
