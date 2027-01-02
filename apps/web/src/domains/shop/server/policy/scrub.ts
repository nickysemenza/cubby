import {
  isCredentialField,
  isPrivateOrderLinkField,
  redactRecordText,
} from "@cubby/schemas/record-redaction";
import type { z } from "zod";

import type { ShopRecord } from "./read";

// Unicode mode matches lone surrogates without splitting valid pairs.
// Postgres rejects unpaired surrogates in jsonb, including after truncation.
export function wellFormedShopText(value: string) {
  return value.replace(/\p{Cs}/gu, "\uFFFD");
}

const cleanShopText = (value: string) =>
  wellFormedShopText(value).replaceAll("\0", "");

export function scrubText(value: string) {
  // Strip NUL bytes (Postgres text/jsonb rejects \0) and scrub secret `key`
  // query parameters that also occur in relative paths, GIDs and URLs.
  return cleanShopText(value).replace(/[?&][^?#\s"'<>]*/gu, (query) => {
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
function walkJson(
  value: z.JSONType,
  transformText: (text: string) => string,
  shouldOmitKey?: (key: string) => boolean,
): z.JSONType {
  if (typeof value === "string") return transformText(value);
  if (Array.isArray(value)) {
    return value.map((item) => walkJson(item, transformText, shouldOmitKey));
  }
  if (value && typeof value === "object") {
    return walkShopRecord(value, transformText, shouldOmitKey);
  }
  return value;
}

function walkShopRecord(
  record: ShopRecord,
  transformText: (text: string) => string,
  shouldOmitKey?: (key: string) => boolean,
): ShopRecord {
  const entries: [string, z.JSONType][] = [];
  for (const [key, child] of Object.entries(record)) {
    const cleanedKey = transformText(key);
    if (shouldOmitKey?.(cleanedKey)) continue;
    entries.push([cleanedKey, walkJson(child, transformText, shouldOmitKey)]);
  }
  return Object.fromEntries(entries);
}

export function scrubRecord(value: ShopRecord): ShopRecord {
  return walkShopRecord(value, scrubText);
}

/** Prepare Shop diagnostics for members. Intake uses scrubRecord and keeps its matching inputs. */
export function scrubShopOrderPayload(
  value: ShopRecord,
  orderToken?: string | null,
): ShopRecord {
  const redact = (text: string) => {
    const cleaned = redactRecordText(cleanShopText(text));
    return orderToken ? cleaned.replaceAll(orderToken, "[Redacted]") : cleaned;
  };
  return walkShopRecord(
    value,
    redact,
    (key) => isCredentialField(key) || isPrivateOrderLinkField(key),
  );
}
