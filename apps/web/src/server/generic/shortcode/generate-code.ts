import {
  SHORTCODE_BODY_LENGTH,
  SHORTCODE_CHARS,
} from "@cubby/schemas/values/shortcode";

/** A code for a table outside the entity kernel, from the shared OCR-safe alphabet. */
export function generateCode(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(SHORTCODE_BODY_LENGTH));
  let body = "";
  for (const byte of bytes)
    body += SHORTCODE_CHARS[byte % SHORTCODE_CHARS.length];
  return `${prefix}-${body}`;
}
