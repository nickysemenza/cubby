/**
 * Reserved prefixes for Apple Health / HealthKit dietary mirrors that must
 * never be ingested as duplicate historical intake.
 */
const EXCLUDED_DIETARY_MIRROR_SOURCE_PREFIXES = [
  "apple_health",
  "apple-health",
  "healthkit",
  "health_mirror",
  "health-mirror",
  "health_dietary",
  "health-dietary",
] as const;

export function isExcludedDietaryMirrorSource(source: string): boolean {
  const normalized = source.trim().toLowerCase();
  return EXCLUDED_DIETARY_MIRROR_SOURCE_PREFIXES.some(
    (prefix) =>
      normalized === prefix ||
      normalized.startsWith(`${prefix}_`) ||
      normalized.startsWith(`${prefix}-`),
  );
}
