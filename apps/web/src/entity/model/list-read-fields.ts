import { withEntityListMedia } from "@cubby/schemas/entity-read-media";
import { listChildCountSchema } from "@cubby/schemas/pagination";
import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import { z } from "zod";

export const listReadRowSchema = z
  .object({ id: z.string() })
  .catchall(z.unknown());
export type ListReadRow = z.output<typeof listReadRowSchema>;

/**
 * The read keys a list or detail read loads. A count reads none; a full page
 * reads its scaffold's list fields, a detail read its detail fields.
 */
export type ListProjection = readonly string[];

/**
 * An entity's one repository read schema: every list and detail key. A key
 * whose list and detail shapes differ accepts either, the richer detail shape
 * first (a page loads the narrow value, a record read the detail override).
 */
function mergeReadSchemas(list: z.ZodObject, detail: z.ZodObject) {
  if (list === detail) return list;
  const fields = { ...list.shape };
  const required = (schema: z.ZodType) =>
    schema instanceof z.ZodOptional ? schema.unwrap() : schema;
  for (const [key, value] of Object.entries(detail.shape)) {
    const page = fields[key];
    if (page === undefined || page === value) {
      fields[key] = value;
      continue;
    }
    // Either side omitting the key keeps it omittable.
    const either = z.union([required(value), required(page)]);
    fields[key] =
      value instanceof z.ZodOptional || page instanceof z.ZodOptional
        ? either.optional()
        : either;
  }
  return z.object(fields);
}

export function compileListReadSchema(schema: z.ZodObject) {
  return {
    schema,
    // Optional on complete rows, but an explicitly requested cover must be loaded.
    omittable: new Set(
      Object.keys(schema.shape).filter(
        (key) =>
          key !== "displayCover" && schema.shape[key] instanceof z.ZodOptional,
      ),
    ),
  };
}

/** Build one entity's canonical repository read schema from data-only generated refs. */
export function compileRepositoryReadSchema<const E extends string>(spec: {
  readonly entity: E;
  readonly list: z.ZodObject;
  readonly detail: z.ZodObject;
  readonly envelopeList: ParseableSchema;
  readonly tree: boolean;
}) {
  if (!(spec.envelopeList instanceof z.ZodObject))
    throw new Error(`${spec.entity} envelopeList must be a ZodObject`);
  const envelope = spec.tree
    ? spec.envelopeList.extend({ childCount: listChildCountSchema })
    : spec.envelopeList;
  const fields = spec.envelopeList.shape.fields;
  const merged = withEntityListMedia(mergeReadSchemas(spec.list, spec.detail));
  const read = spec.tree
    ? merged.extend({ childCount: listChildCountSchema })
    : merged;
  return {
    entity: spec.entity,
    listKeys: new Set(Object.keys(envelope.shape)),
    listEnvelopeKeys:
      fields instanceof z.ZodObject ? Object.keys(fields.shape) : [],
    ...compileListReadSchema(read),
  } as const;
}
