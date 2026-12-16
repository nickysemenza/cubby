import {
  LEGACY_SHORTCODE_PREFIX,
  PUBLIC_SHORTCODE_PREFIXES,
} from "@cubby/schemas/values/shortcode";

export function looksLikeShortcode(value: string) {
  const upper = value.toUpperCase();
  return (
    [
      ...PUBLIC_SHORTCODE_PREFIXES,
      ...Object.keys(LEGACY_SHORTCODE_PREFIX),
    ].some((prefix) => upper.startsWith(prefix)) ||
    /^[A-Z]{1,8}-[A-Za-z0-9]{4,5}$/u.test(value)
  );
}
