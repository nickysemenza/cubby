import type { z } from "zod";

import type { ShopRecord } from "./read";

export function scrubText(value: string) {
  // Strip NUL bytes (Postgres text/jsonb rejects \0) and scrub secret `key`
  // query parameters that also occur in relative paths, GIDs and URLs.
  return value.replaceAll("\0", "").replace(/[?&][^?#\s"'<>]*/gu, (query) => {
    const kept = query
      .slice(1)
      .split("&")
      .filter((part) => {
        const [name] = part.split("=", 1);
        return (
          new URLSearchParams(name?.replace(/^amp;/iu, "") + "=")
            .keys()
            .next()
            .value?.toLowerCase() !== "key"
        );
      });
    return kept.length ? query[0] + kept.join("&") : "";
  });
}
function scrub(value: z.JSONType): z.JSONType {
  if (typeof value === "string") return scrubText(value);
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === "object") return scrubRecord(value);
  return value;
}
export function scrubRecord(value: ShopRecord): ShopRecord {
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [scrubText(key), scrub(child)]),
  );
}
