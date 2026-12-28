import type { EntityFieldModel } from "@cubby/schemas/entity-fields";
import {
  fieldEnvelopeFor,
  fieldValueOf,
  fieldDecisionOf,
} from "@cubby/schemas/field-envelope";
import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import { z } from "zod";

import { readPathValue } from "./read-path";

type ReferenceField = Pick<
  EntityFieldModel["fields"][number],
  "key" | "readKey" | "reference" | "display"
>;

const referenceObject = z.object({
  id: z.string(),
  name: z.string().nullish(),
  emoji: z.string().nullish(),
});

export interface ReferenceItem {
  id: string;
  name: string | null;
  emoji?: string | null;
  amount?: number | null;
  /** This target is only a saved AI suggestion, for some or all of its share. */
  suggested?: true;
}

export interface ReferenceFieldValue {
  entity: string;
  items: ReferenceItem[];
}

/**
 * One declared key off a read projection, parsed with the schema the caller
 * knows that key by. The manifest names the key; the schema is the value's
 * own contract.
 *
 * Reads the record's own property (a projection row carries its keys itself),
 * not a loose-object parse: reference cells call this several times each, and
 * that parse copied the whole row per call.
 */
export const readRecordField = <TRecord extends object, TValue>(
  record: TRecord,
  key: string,
  schema: ParseableSchema<TValue>,
): TValue => {
  if (Array.isArray(record))
    throw new TypeError(`Cannot read "${key}" off an array as a record`);
  const envelope = fieldEnvelopeFor(record, key);
  if (envelope) return schema.parse(fieldValueOf(envelope));
  const property = Object.getOwnPropertyDescriptor(record, key);
  return schema.parse(
    property?.get ? property.get.call(record) : property?.value,
  );
};

const unknownValue = z.unknown();
const optionalString = z.string().nullish();
const numberValue = z.number();
const optionalNumber = z.number().nullish();
const nullableString = z.string().nullable();
const optionalBoolean = z.boolean().optional();
const allocationShares = z.array(z.looseObject({})).optional();

export const referenceAllocationsKey = (key: string) =>
  `${key.replace(/Ids?$/u, "")}Allocations`;

const referenceIds = z.union([z.string(), z.array(z.string())]).nullish();

const referenceObjectValue = referenceObject.nullish();
const referenceObjects = z.array(referenceObject).nullish();
const referenceIdList = z.array(z.string()).nullish();

const multipleItems = (raw: unknown, nested: unknown): ReferenceItem[] => {
  const ids = referenceIdList.parse(raw) ?? [];
  const nestedItems = referenceObjects.safeParse(nested);
  if (ids.length === 0 && nestedItems.success && nestedItems.data)
    return nestedItems.data.map((item) => ({
      id: item.id,
      name: item.name ?? null,
      emoji: item.emoji ?? null,
    }));
  return ids.map((id) => ({ id, name: null }));
};

const singleItem = (
  raw: unknown,
  nested: unknown,
  nestedName: string | null,
): ReferenceItem[] => {
  const id = optionalString.parse(raw) ?? null;
  const nestedItem = referenceObjectValue.safeParse(nested);
  const resolved = nestedItem.success ? (nestedItem.data ?? null) : null;
  const itemId = id ?? resolved?.id ?? null;
  return itemId === null
    ? []
    : [
        {
          id: itemId,
          name: nestedName ?? resolved?.name ?? null,
          emoji: resolved?.emoji,
        },
      ];
};

const storedReference = <TRecord extends object>(
  record: TRecord,
  field: ReferenceField,
  intent: "stored" | "display",
): ReferenceFieldValue | null => {
  if (intent !== "stored" || !field.reference || field.reference.multiple)
    return null;
  const envelope = fieldEnvelopeFor(record, field.readKey ?? field.key);
  if (!envelope) return null;
  const assignment = envelope.current.assignment;
  const id =
    assignment?.kind === "value"
      ? nullableString.parse(assignment.value)
      : null;
  const base = field.key.replace(/Ids?$/u, "");
  const raw =
    field.readKey === null
      ? undefined
      : readRecordField(record, field.readKey, unknownValue);
  const carriesStoredTarget = raw === id;
  const nested = readRecordField(record, base, unknownValue);
  const nestedName =
    (field.display.labelPath === null
      ? null
      : optionalString.parse(readPathValue(record, field.display.labelPath))) ??
    readRecordField(record, `${base}Name`, optionalString) ??
    null;
  return {
    entity: field.reference.entity,
    items: singleItem(
      id,
      carriesStoredTarget ? nested : null,
      carriesStoredTarget ? nestedName : null,
    ),
  };
};

/**
 * The linked record(s) a reference field names. A projection carries the
 * shortcode under the field's `readKey` (`projectId`), or nests the target
 * under the key minus `Id` (`parent`, `product`); the label comes from
 * declared `display.labelPath`, then `<key minus Id>Name` (`vendorName`),
 * then the nested record's `name`, then
 * the shortcode itself. Kept free of React so the editor request builders
 * the eager route chunks load can seed from it.
 */
export function readReferenceField<TRecord extends object>(
  record: TRecord,
  field: ReferenceField,
  intent: "stored" | "display" = "stored",
): ReferenceFieldValue | null {
  const reference = field.reference;
  if (reference === null) return null;
  const base = field.key.replace(/Ids?$/u, "");
  const nested = readRecordField(record, base, unknownValue);
  if (numberValue.safeParse(nested).success) return null;
  const nestedName =
    (field.display.labelPath === null
      ? null
      : optionalString.parse(readPathValue(record, field.display.labelPath))) ??
    readRecordField(record, `${base}Name`, optionalString) ??
    null;
  const raw =
    field.readKey === null
      ? undefined
      : readRecordField(record, field.readKey, unknownValue);
  const assigned = storedReference(record, field, intent);
  if (assigned) return assigned;
  // An explicitly empty effective result must not resurrect a nested target.
  const envelope = fieldEnvelopeFor(record, field.readKey ?? field.key);
  if (envelope && fieldValueOf(envelope) === null)
    return { entity: reference.entity, items: [] };
  // A reference whose read key carries a count (recipe `meals` reads
  // `meals`) names related records without listing them; it renders as
  // the scalar it is.
  const parsedIds = referenceIds.safeParse(raw);
  const parsedObject = referenceObjectValue.safeParse(raw);
  const parsedNested = referenceObjects.safeParse(raw);
  // Some enriched detail projections put the linked record itself under the
  // field's read key (for example location.product), while older projections
  // put a shortcode there. Normalize both shapes before rendering so an
  // expanded relation never falls through to the scalar identifier parser.
  if (!parsedIds.success && !parsedObject.success && !parsedNested.success)
    return null;
  const normalizedRaw =
    parsedIds.success && parsedIds.data !== undefined
      ? parsedIds.data
      : undefined;
  const normalizedNested = parsedNested.success
    ? (parsedNested.data ?? nested)
    : parsedObject.success
      ? (parsedObject.data ?? nested)
      : nested;
  return {
    entity: reference.entity,
    items: reference.multiple
      ? multipleItems(normalizedRaw, normalizedNested)
      : singleItem(normalizedRaw, normalizedNested, nestedName).map((item) => ({
          ...item,
          emoji:
            item.emoji ??
            readRecordField(record, `${base}Emoji`, optionalString),
        })),
  };
}

/** Effective references share the <stem>Allocations projection and Id/Name
 * vocabulary. Assignment readers retain the stored value for editing. */
export function readDisplayReferenceField<TRecord extends object>(
  record: TRecord,
  field: ReferenceField,
):
  | (ReferenceFieldValue & {
      /** Some share has no target, or is open for more than a suggestion. */
      incomplete?: boolean;
      unclassifiedAllocations?: { amount?: number | null }[];
    })
  | null {
  const normalized = readReferenceField(record, field, "display");
  if (normalized === null || field.reference?.multiple) return normalized;
  const envelope = fieldEnvelopeFor(record, field.readKey ?? field.key);
  if (!envelope) return normalized;
  const decision = fieldDecisionOf(envelope);
  const stem = field.key.replace(/Ids?$/u, "");
  const allocations = readRecordField(
    record,
    referenceAllocationsKey(field.key),
    allocationShares,
  );
  const shares = (allocations ?? []).map((share) => ({
    id: readRecordField(share, `${stem}Id`, optionalString) ?? null,
    name: readRecordField(share, `${stem}Name`, optionalString) ?? null,
    incomplete: readRecordField(share, "incomplete", optionalBoolean) ?? false,
    suggested: readRecordField(share, "suggested", optionalBoolean) ?? false,
    amount: readRecordField(share, "amount", optionalNumber),
  }));
  const suggestedIds = new Set(
    shares.flatMap((share) => (share.suggested ? [share.id] : [])),
  );
  if (decision?.provenance?.kind === "allocated") {
    const items = new Map<string, ReferenceItem>();
    for (const share of shares)
      if (share.id) {
        const item: ReferenceItem = { id: share.id, name: share.name };
        if (share.amount !== undefined) item.amount = share.amount;
        if (suggestedIds.has(share.id)) item.suggested = true;
        items.set(share.id, item);
      }
    return {
      entity: normalized.entity,
      items: shares.length === 0 ? normalized.items : [...items.values()],
      unclassifiedAllocations: shares
        .filter((share) => !share.id)
        .map((share) => ({ amount: share.amount })),
      incomplete:
        shares.length === 0 ||
        shares.some(
          (share) => !share.id || (share.incomplete && !share.suggested),
        ),
    };
  }
  const provenance = decision?.provenance;
  const source =
    provenance?.kind === "inherited" || provenance?.kind === "default"
      ? provenance.source
      : null;
  // Identity and shape are normalized once by readReferenceField. Display only
  // enriches those targets with allocation or provenance labels.
  return {
    ...normalized,
    items: normalized.items.map((item) => ({
      ...item,
      ...(suggestedIds.has(item.id) ? { suggested: true } : {}),
      name:
        shares.find((share) => share.id === item.id)?.name ??
        item.name ??
        (source?.entityKind === normalized.entity && source.entityId === item.id
          ? source.name
          : null),
    })),
  };
}
