import { fieldEnvelopeFor, fieldValueOf } from "@cubby/schemas/field-envelope";

function partyName(record: unknown, key: "fromPartyName" | "toPartyName") {
  const envelope = fieldEnvelopeFor(record, key);
  const value = envelope
    ? fieldValueOf(envelope)
    : record && typeof record === "object" && key in record
      ? (record as Partial<Record<typeof key, unknown>>)[key]
      : undefined;
  return typeof value === "string" ? value.trim() : "";
}

/** Prefer the transfer read's party names and only parse legacy titles. */
export function transferPeople(title?: string, record?: unknown): string[] {
  const from = partyName(record, "fromPartyName");
  const to = partyName(record, "toPartyName");
  if (from && to) return [...new Set([from, to])];
  const ends = title?.split(" → ").map((name) => name.trim()) ?? [];
  return ends.length === 2 && ends.every(Boolean) ? [...new Set(ends)] : [];
}
