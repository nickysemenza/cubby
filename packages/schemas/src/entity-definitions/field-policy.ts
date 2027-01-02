import { z } from "zod";
import { timestampedFields } from "../base-entity";

/** Read projections are never accepted as member-authored create or update values. */
export const readOnly = <const Schema extends z.ZodType>(read: Schema) => ({
  read,
  create: null,
  update: null,
});

/** Required on create, optional on update. */
export const requiredVal = <const Schema extends z.ZodType>(
  schema: Schema,
) => ({
  read: schema,
  create: schema,
  update: schema.optional(),
});

/** Optional on create and update; read returns the non-null value. */
export const optionalVal = <const Schema extends z.ZodType>(
  schema: Schema,
) => ({
  read: schema,
  create: schema.optional(),
  update: schema.optional(),
});

/** Defaulted on create, optional on update. */
export const defaultVal = <
  const Schema extends z.ZodType,
  const Fallback extends Exclude<z.output<Schema>, undefined>,
>(
  schema: Schema,
  fallback: Fallback,
) => ({
  read: schema,
  create: schema.default(fallback),
  update: schema.optional(),
});

/** Read-only field with optional extra metadata (display, nullable, label, provenance, etc.). */
export function readField<
  const Key extends string,
  const Schema extends z.ZodType,
>(
  key: Key,
  read: Schema,
): {
  key: Key;
  validation: { read: Schema; create: null; update: null };
};
export function readField<
  const Key extends string,
  const Schema extends z.ZodType,
  const Extra extends Record<string, unknown>,
>(
  key: Key,
  read: Schema,
  extra: Extra,
): {
  key: Key;
  validation: { read: Schema; create: null; update: null };
} & Extra;
export function readField(
  key: string,
  read: z.ZodType,
  extra?: Record<string, unknown>,
) {
  return {
    key,
    validation: readOnly(read),
    ...extra,
  };
}

/** Read-only field hidden from both list and detail surfaces. */
export function hiddenField<
  const Key extends string,
  const Schema extends z.ZodType,
>(
  key: Key,
  read: Schema,
): {
  display: { detail: false; list: false };
  key: Key;
  validation: { read: Schema; create: null; update: null };
};
export function hiddenField<
  const Key extends string,
  const Schema extends z.ZodType,
  const Extra extends Record<string, unknown>,
>(
  key: Key,
  read: Schema,
  extra: Extra,
): {
  display: { detail: false; list: false };
  key: Key;
  validation: { read: Schema; create: null; update: null };
} & Extra;
export function hiddenField(
  key: string,
  read: z.ZodType,
  extra?: Record<string, unknown>,
) {
  return {
    display: { detail: false as const, list: false as const },
    key,
    validation: readOnly(read),
    ...extra,
  };
}

/** Standard soft-deletable shortcode entity base fields (`id`, timestamps, storage-only `shortcode`/`deletedAt`). */
export const recordBaseFields = <const Schema extends z.ZodType>(
  idSchema: Schema,
  timestamps?: { list?: false; detail?: false; format?: "timestamp" },
): [
  ReturnType<typeof idField<Schema>>,
  ...ReturnType<typeof softDeleteAuditTail>,
] => [idField(idSchema), ...softDeleteAuditTail(timestamps ?? { list: false })];

/** An ordinary stored reference inherits its target from the field; explicit null opts out. */
export const storedReference = (
  storage: string | null | undefined,
  field:
    | {
        key?: string;
        kind?: string;
        reference?: { entity: string; multiple?: boolean } | null;
      }
    | undefined,
): string | null => {
  if (storage !== undefined) {
    if (
      storage !== null &&
      field?.kind === "identifier" &&
      field.reference &&
      !field.reference.multiple &&
      storage !== field.reference.entity
    )
      throw new Error(
        `Stored reference ${field.key ?? "field"} targets ${storage}, but its field references ${field.reference.entity}.`,
      );
    return storage;
  }
  return field?.kind === "identifier" && !field.reference?.multiple
    ? (field.reference?.entity ?? null)
    : null;
};

/** Record timestamps share validation; declarations retain their reading placement. */
export const timestampField = <
  const Key extends keyof typeof timestampedFields,
>(
  key: Key,
  display: {
    list?: false;
    detail?: false;
    format?: "timestamp";
    listHidden?: boolean;
    listOrder?: number;
  } = {
    list: false,
  },
) => ({
  key,
  kind: "timestamp" as const,
  display,
  validation: readOnly(timestampedFields[key]),
});

/** The public shortcode id, a record fact rather than a column to show. */
export const idField = <const Schema extends z.ZodType>(read: Schema) => ({
  display: { detail: false as const, list: false as const },
  key: "id" as const,
  kind: "identifier" as const,
  validation: readOnly(read),
});

/** Alias writes retain spelling and first occurrence after trimming and dropping blanks. */
export const normalizeAliases = (aliases: readonly string[]): string[] => [
  ...new Set(aliases.map((alias) => alias.trim()).filter(Boolean)),
];

/** Apply only to write inputs; stored read projections preserve historical values. */
export const aliasList = z.array(z.string()).transform(normalizeAliases);

/** Non-empty string on read; trimmed non-empty on create and optional on update. */
export const trimmedNameVal = () => ({
  read: z.string().min(1),
  create: z.string().trim().min(1),
  update: z.string().trim().min(1).optional(),
});

/** Defaulted to null on read and create, optional nullable on update. */
export const nullableDefaultVal = <const Schema extends z.ZodType>(
  schema: Schema,
) => ({
  read: schema.nullable().default(null),
  create: schema.nullable().default(null),
  update: schema.nullable().optional(),
});

/** Primary identity name field shared by named catalog entities. */
export const identityNameField = () => ({
  key: "name" as const,
  column: true as const,
  control: true as const,
  display: {
    columnGroup: "Identity",
    priority: "essential" as const,
    mobile: { slot: "title" as const, priority: 1 },
  },
  validation: requiredVal(z.string().trim().min(1).max(200)),
});

/** Optional notes textarea under the Details group. */
export const detailsNotesField = <const Schema extends z.ZodType>(
  schema: Schema,
) => ({
  key: "notes" as const,
  column: true as const,
  control: { kind: "textarea" as const },
  display: {
    columnGroup: "Details",
    list: false as const,
  },
  validation: defaultVal(schema, null as Exclude<z.output<Schema>, undefined>),
});

/** Alias list field backed by `text[]` with normalized write inputs. */
export const aliasesField = <const Display extends Record<string, unknown>>(
  display: Display,
  options?: { readonly textArray?: true; readonly defaultRead?: true },
) => ({
  key: "aliases" as const,
  column: {
    defaultValue: "'{}'::text[]" as const,
    ...(options?.textArray ? { specialized: "text-array" as const } : {}),
  },
  collection: { key: "value" as const },
  control: true as const,
  display,
  validation: {
    read: options?.defaultRead
      ? z.array(z.string()).default([])
      : z.array(z.string()),
    create: aliasList.default([]),
    update: aliasList.optional(),
  },
});

/** Hidden audit timestamps plus storage-only shortcode and soft-delete columns. */
export const softDeleteAuditTail = (
  timestamps: { list?: false; detail?: false; format?: "timestamp" } = {
    detail: false,
    list: false,
  },
): [
  ReturnType<typeof timestampField<"createdAt">>,
  ReturnType<typeof timestampField<"updatedAt">>,
  { output: false; key: "shortcode"; kind: "text" },
  { output: false; key: "deletedAt"; kind: "timestamp"; nullable: true },
] => [
  timestampField("createdAt", timestamps),
  timestampField("updatedAt", timestamps),
  { output: false, key: "shortcode", kind: "text" },
  { output: false, key: "deletedAt", kind: "timestamp", nullable: true },
];

export const inheritedFieldExplanationPaths = <F extends string>(field: F) => ({
  projections: {
    list: field,
    detail: field,
    summary: field,
  },
  sourceDependencies: [
    {
      path: `fields.${field}.result.decision.provenance.source`,
      label: "Source",
    },
    {
      path: `fields.${field}.current.assignment.value`,
      label: "Stored override",
    },
    {
      path: `fields.${field}.current.controls.reset.preview.result.decision.outcome.value`,
      label: "Inherited value",
    },
  ],
});

const inheritanceMode = z.enum(["inherit", "explicit"]);

/** Whether a sibling field keeps its own value or follows its parent record's. */
export const inheritanceModeField = <const Key extends string>(key: Key) => ({
  output: false as const,
  key,
  column: {
    defaultValue: "'inherit'" as const,
    specialized: "enum:inheritance-mode" as const,
  },
  kind: "enum" as const,
  validation: {
    read: null,
    create: inheritanceMode.optional(),
    update: inheritanceMode.optional(),
  },
  display: {
    optionRole: "category" as const,
    optionColor: "domain-house" as const,
    optionGlyph: "inherited" as const,
    valueOptions: [
      { value: "inherit", label: "Inherit" },
      { value: "explicit", label: "Explicit" },
    ],
  },
});
