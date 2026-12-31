import { fieldEnvelopeFor, fieldValueOf } from "@cubby/schemas/field-envelope";

export type TransferPerson = {
  id: string | null;
  name: string;
};

function partyField(
  record: unknown,
  key: "fromPartyId" | "toPartyId" | "fromPartyName" | "toPartyName",
): string {
  const envelope = fieldEnvelopeFor(record, key);
  const value = envelope
    ? fieldValueOf(envelope)
    : record && typeof record === "object" && key in record
      ? (record as Partial<Record<typeof key, unknown>>)[key]
      : undefined;
  return typeof value === "string" ? value.trim() : "";
}

function deduplicate(people: TransferPerson[]): TransferPerson[] {
  const seen = new Set<string>();
  const out: TransferPerson[] = [];
  for (const person of people) {
    const key = person.id ?? person.name;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(person);
  }
  return out;
}

/** Uses the record's parties when it is loaded; a pill or picker with only the title gets names without IDs. */
export function transferPeople(
  title?: string,
  record?: unknown,
): TransferPerson[] {
  const fromName = partyField(record, "fromPartyName");
  const toName = partyField(record, "toPartyName");
  if (fromName && toName) {
    const fromId = partyField(record, "fromPartyId") || null;
    const toId = partyField(record, "toPartyId") || null;
    return deduplicate([
      { id: fromId, name: fromName },
      { id: toId, name: toName },
    ]);
  }
  const ends = title?.split(" → ").map((name) => name.trim()) ?? [];
  return ends.length === 2 && ends.every(Boolean)
    ? deduplicate(ends.map((name) => ({ id: null, name })))
    : [];
}
