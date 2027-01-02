import type { Entity } from "./entity-core";
import {
  isCredentialField,
  isPrivateOrderLinkField,
  redactRecordText,
} from "./record-redaction";

const rawJsonFields: Partial<Record<Entity, readonly string[]>> = {
  cookbook: ["rawJson", "report"],
  image: ["embeddedMetadata", "images"],
  imageJob: ["runtime", "result"],
  run: [
    "input",
    "progress",
    "liveProgress",
    "progressHistory",
    "progressEventIds",
  ],
  shopOrder: ["rawPayload"],
  sourceTransactionRecord: [
    "providerData",
    "identityProof",
    "identityResolution",
  ],
  transactionImport: ["coverage"],
  vendor: ["orderEmailSenderPolicies"],
};

type StoredValue =
  | null
  | string
  | number
  | boolean
  | StoredValue[]
  | { [field: string]: StoredValue };

function storedValue(
  value: unknown,
  orderToken: string | null,
  field?: string,
): StoredValue {
  if (value === null) return null;
  if (field && (isCredentialField(field) || isPrivateOrderLinkField(field)))
    return "Recorded";
  if (typeof value === "string")
    return redactRecordText(
      orderToken ? value.replaceAll(orderToken, "[Redacted]") : value,
    );
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value))
    return value.map((item) => storedValue(item, orderToken));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([key, child]) => child !== undefined && safeKey(key, orderToken),
        )
        .map(([key, child]) => [key, storedValue(child, orderToken, key)]),
    );
  }
  return null;
}

function safeKey(key: string, orderToken: string | null): boolean {
  return (
    (!orderToken || !key.includes(orderToken)) && redactRecordText(key) === key
  );
}

/** Project the record already authorized and returned by the ordinary entity read. */
export function buildStoredRecord(
  entity: Entity,
  record: Readonly<Record<string, unknown>>,
) {
  const token = record.orderStatusToken;
  const orderToken =
    typeof token === "string" && token !== "Recorded" ? token : null;
  const entries: [string, StoredValue][] = [];
  const omitted: { field: string; reason: "untyped-json" }[] = [];
  for (const [field, value] of Object.entries(record)) {
    if (value === undefined) continue;
    if (rawJsonFields[entity]?.includes(field)) {
      omitted.push({ field, reason: "untyped-json" });
    } else if (safeKey(field, orderToken)) {
      entries.push([field, storedValue(value, orderToken, field)]);
    }
  }
  return { fields: Object.fromEntries(entries), omitted };
}
