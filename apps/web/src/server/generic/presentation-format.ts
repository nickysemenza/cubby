import { entityRoster } from "@cubby/schemas/entity-roster";
import { parseShortcode } from "@cubby/schemas/values/shortcode";

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function isRawEntityIdentifier(text: string): boolean {
  return parseShortcode(text) !== null || UUID_RE.test(text);
}

export function entityKindLabel(
  entityKind: string | null | undefined,
  fallback = "linked record",
): string {
  if (!entityKind) return fallback;
  return (
    entityRoster[entityKind as keyof typeof entityRoster]?.singular ?? fallback
  );
}

export function cleanText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
