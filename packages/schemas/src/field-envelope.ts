import { z } from "zod";

import { entitySchema } from "./entity-core";
import { fieldEmptyReason } from "./field-outcome";
export { fieldEmptyReason } from "./field-outcome";

/** Private raw-read witnesses; outward field envelopes carry their own publication identity. */
export const storedProjectionVersionsSchema = z
  .record(z.string(), z.string().nullable())
  .optional();

/** Schema identities own validation graphs; record values never enter this cache. */
const shareSchema = <Input extends z.ZodType, Output extends z.ZodType>(
  build: (input: Input) => Output,
) => {
  const schemas = new WeakMap<Input, Output>();
  return (input: Input): Output => {
    let schema = schemas.get(input);
    if (schema === undefined) {
      schema = build(input);
      schemas.set(input, schema);
    }
    return schema;
  };
};

// Share the check while preserving each value schema's identity for JSON Schema.
const fieldValuePresent = z.refine(
  (value) => value !== null && value !== undefined,
  { error: "A field value must use an explicit empty outcome instead of null" },
);

/** Null/absence is represented by an intent or outcome, never a value arm. */
function fieldValueSchema<S extends z.ZodType>(
  schema: S,
): z.ZodType<NonNullable<z.output<S>>>;
function fieldValueSchema(schema: z.ZodType): z.ZodType {
  if (
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodPrefault ||
    schema instanceof z.ZodNonOptional ||
    schema instanceof z.ZodReadonly
  ) {
    const inner = schema.unwrap();
    if (!(inner instanceof z.ZodType))
      throw new Error("A field value must use a Zod schema");
    return fieldValueSchema(inner);
  }
  if (schema instanceof z.ZodUnion) {
    const options = schema.options
      .map((option) => {
        if (!(option instanceof z.ZodType))
          throw new Error("A field value must use a Zod schema");
        return fieldValueSchema(option);
      })
      .filter((option) => !(option instanceof z.ZodNever));
    const first = options[0];
    if (first === undefined) return z.never();
    return options.length === 1 ? first : z.union(options);
  }
  if (
    schema instanceof z.ZodNull ||
    schema instanceof z.ZodUndefined ||
    schema instanceof z.ZodVoid
  )
    return z.never();
  return schema.check(fieldValuePresent);
}

/** Public sources retain their label without importing the generated manifest. */
export const fieldSource = z.object({
  entityKind: entitySchema,
  entityId: z.string(),
  name: z.string().nullable(),
});

/**
 * An own value belongs to its record. Who wrote it (a person or Cubby) is not
 * part of the read; `fieldExplanation.origin` answers it on request.
 */
export const fieldAssignmentOwnership = z.object({ kind: z.literal("record") });

export const fieldProvenance = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("own"),
    ownership: fieldAssignmentOwnership,
  }),
  z.object({ kind: z.literal("inherited"), source: fieldSource }),
  z.object({ kind: z.literal("default"), source: fieldSource.nullable() }),
  z.object({ kind: z.literal("allocated") }),
  z.object({ kind: z.literal("computed") }),
]);

/** Declarations specialize permitted intents; allocation is never an intent. */
export const fieldAssignment = shareSchema(<S extends z.ZodType>(stored: S) =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("inherit") }),
    z.object({ kind: z.literal("none") }),
    z.object({
      kind: z.literal("value"),
      value: fieldValueSchema(stored),
      ownership: fieldAssignmentOwnership,
    }),
  ]),
);

/** The outcome and its provenance always describe the same computation. */
export const fieldDecision = shareSchema(<V extends z.ZodType>(value: V) =>
  z.object({
    outcome: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("value"), value: fieldValueSchema(value) }),
      z.object({
        kind: z.literal("empty"),
        reason: fieldEmptyReason,
      }),
    ]),
    provenance: fieldProvenance.nullable(),
  }),
);

export const fieldResult = shareSchema(<V extends z.ZodType>(value: V) =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("missing") }),
    z.object({ kind: z.literal("live"), decision: fieldDecision(value) }),
    z.object({
      kind: z.literal("cached"),
      decision: fieldDecision(value),
      computedAt: z.iso.datetime(),
      freshness: z.enum(["fresh", "stale"]),
    }),
  ]),
);

const fieldResetPreview = shareSchema(<V extends z.ZodType>(value: V) => {
  const result = fieldResult(value);
  return z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("not_loaded") }),
    z.object({
      kind: z.literal("ready"),
      result: z.discriminatedUnion("kind", [
        result.options[1],
        result.options[2].extend({ freshness: z.literal("fresh") }),
      ]),
    }),
  ]);
});

const fieldControls = shareSchema(<V extends z.ZodType>(value: V) =>
  z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("readonly"),
      reason: z.enum(["computed", "allocated", "not_allowed"]),
    }),
    z.object({
      kind: z.literal("editable"),
      canSetNone: z.boolean(),
      canConfirm: z.boolean(),
      reset: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("unavailable") }),
        z.object({
          kind: z.literal("available"),
          preview: fieldResetPreview(value),
        }),
      ]),
    }),
  ]),
);

type FieldProvenance = z.output<typeof fieldProvenance>;
type FieldEmptyReason = z.output<typeof fieldEmptyReason>;

type FieldAssignmentValue<T> =
  | { kind: "inherit" }
  | { kind: "none" }
  | { kind: "value"; value: T; ownership: { kind: "record" } };

type FieldDecisionValue<T> = {
  outcome:
    | { kind: "value"; value: T }
    | { kind: "empty"; reason: FieldEmptyReason };
  provenance: FieldProvenance | null;
};

type FieldResultValue<T> =
  | { kind: "missing" }
  | { kind: "live"; decision: FieldDecisionValue<T> }
  | {
      kind: "cached";
      decision: FieldDecisionValue<T>;
      computedAt: string;
      freshness: "fresh" | "stale";
    };

type FieldResetPreviewValue<T> =
  | { kind: "not_loaded" }
  | {
      kind: "ready";
      result:
        | { kind: "live"; decision: FieldDecisionValue<T> }
        | {
            kind: "cached";
            decision: FieldDecisionValue<T>;
            computedAt: string;
            freshness: "fresh";
          };
    };

type FieldControlsValue<T> =
  | { kind: "readonly"; reason: "computed" | "allocated" | "not_allowed" }
  | {
      kind: "editable";
      canSetNone: boolean;
      canConfirm: boolean;
      reset:
        | { kind: "unavailable" }
        | { kind: "available"; preview: FieldResetPreviewValue<T> };
    };

type FieldEnvelopeValue<SVal, VVal> = {
  current: {
    assignment: FieldAssignmentValue<SVal> | null;
    controls: FieldControlsValue<VVal>;
  };
  result: FieldResultValue<VVal>;
};

type ComputedFieldEnvelopeValue<VVal> = {
  current: {
    assignment: null;
    controls: {
      kind: "readonly";
      reason: "computed" | "allocated" | "not_allowed";
    };
  };
  result: FieldResultValue<VVal>;
};

/** Current assignment and controls must never be reconstructed from a cache. */
export const fieldEnvelope = <S extends z.ZodType, V extends z.ZodType>(
  stored: S,
  effective: V,
): z.ZodType<
  FieldEnvelopeValue<NonNullable<z.output<S>>, NonNullable<z.output<V>>>
> =>
  z.object({
    current: z.object({
      assignment: fieldAssignment(stored).nullable(),
      controls: fieldControls(effective),
    }),
    result: fieldResult(effective),
  });

/** Computed fields expose no fictitious assignment or edit capability. */
export const computedFieldEnvelope = <V extends z.ZodType>(
  effective: V,
): z.ZodType<ComputedFieldEnvelopeValue<NonNullable<z.output<V>>>> =>
  z.object({
    current: z.object({
      assignment: z.null(),
      controls: z.object({
        kind: z.literal("readonly"),
        reason: z.enum(["computed", "allocated", "not_allowed"]),
      }),
    }),
    result: fieldResult(effective),
  });

type StoredFieldSchemas = Readonly<Record<string, z.ZodType | null>>;

// Each stored/effective pair shares one wrapper across its read projections.
const lazyEnvelopeTargets = new WeakMap<z.ZodType, () => z.ZodType>();
const lazyComputedEnvelopes = new WeakMap<z.ZodType, z.ZodType>();
const lazyAssignedEnvelopes = new WeakMap<
  z.ZodType,
  WeakMap<z.ZodType, z.ZodType>
>();

/**
 * A field's envelope graph builds on first parse, JSON Schema export or shape
 * walk. Read schemas are declared at module load for every entity, but an
 * isolate parses only the few it serves; eager construction kept tens of
 * thousands of envelope objects in every Worker isolate (#5075).
 */
const lazyEnvelopeSchema = (stored: z.ZodType | null, effective: z.ZodType) => {
  let schemas = lazyComputedEnvelopes;
  if (stored !== null) {
    schemas = lazyAssignedEnvelopes.get(stored) ?? new WeakMap();
    lazyAssignedEnvelopes.set(stored, schemas);
  }
  let schema = schemas.get(effective);
  if (schema === undefined) {
    let envelope: z.ZodType | undefined;
    const build = () =>
      (envelope ??=
        stored === null
          ? computedFieldEnvelope(effective)
          : fieldEnvelope(stored, effective));
    schema = z.lazy(build);
    schemas.set(effective, schema);
    lazyEnvelopeTargets.set(schema, build);
  }
  return schema;
};

/**
 * One field's envelope schema as built, for code that inspects its structure
 * (`current.assignment`, `result`) rather than parsing with it.
 */
export function unwrapFieldEnvelope<T extends z.ZodType | undefined>(
  schema: T,
): z.ZodType | T {
  const build = schema && lazyEnvelopeTargets.get(schema);
  return build ? build() : schema;
}

type EnvelopedReadFields<
  ReadFields extends z.ZodRawShape,
  Stored extends StoredFieldSchemas,
> = {
  [K in keyof ReadFields & keyof Stored]: ReadFields[K] extends z.ZodType
    ? Stored[K] extends z.ZodType
      ? z.ZodType<
          FieldEnvelopeValue<
            NonNullable<z.output<Stored[K]>>,
            NonNullable<z.output<ReadFields[K]>>
          >
        >
      : z.ZodType<
          ComputedFieldEnvelopeValue<NonNullable<z.output<ReadFields[K]>>>
        >
    : never;
};

type PublicFieldSchemas<S extends z.ZodRawShape, P extends z.ZodRawShape> = {
  [K in keyof S]: K extends keyof P ? P[K] : S[K];
};
type PublicReadOutput<S extends z.ZodType, P extends z.ZodRawShape> = {
  [K in keyof z.output<S>]: K extends keyof P ? z.output<P[K]> : z.output<S>[K];
};

/**
 * Each projection envelopes only fields it actually reads. The field's stored
 * schema comes from its declaration; the effective schema comes from this read.
 */
export function withFieldEnvelopes<
  ReadFields extends z.ZodRawShape,
  Stored extends StoredFieldSchemas,
  Public extends z.ZodRawShape = Record<never, never>,
>(
  schema: z.ZodObject<ReadFields>,
  storedFields: Stored,
  publicReadFields?: Public,
): z.ZodObject<
  Omit<
    PublicFieldSchemas<ReadFields, Public>,
    | keyof Stored
    | "fieldResolutions"
    | "storedProjectionVersions"
    | "derived"
    | "fields"
  > & {
    fields: z.ZodObject<
      EnvelopedReadFields<PublicFieldSchemas<ReadFields, Public>, Stored>
    >;
  }
>;
export function withFieldEnvelopes<
  S extends z.ZodType,
  Stored extends StoredFieldSchemas,
  Public extends z.ZodRawShape = Record<never, never>,
>(
  schema: S,
  storedFields: Stored,
  publicReadFields?: Public,
): z.ZodType<
  Omit<
    PublicReadOutput<S, Public>,
    | keyof Stored
    | "fieldResolutions"
    | "storedProjectionVersions"
    | "derived"
    | "fields"
  > & {
    fields: {
      [
        K in keyof PublicReadOutput<S, Public> & keyof Stored
      ]: Stored[K] extends z.ZodType
        ? FieldEnvelopeValue<
            NonNullable<z.output<Stored[K]>>,
            NonNullable<PublicReadOutput<S, Public>[K]>
          >
        : ComputedFieldEnvelopeValue<
            NonNullable<PublicReadOutput<S, Public>[K]>
          >;
    };
  }
>;
export function withFieldEnvelopes(
  schema: z.ZodType,
  storedFields: StoredFieldSchemas,
  publicReadFields: z.ZodRawShape = {},
): z.ZodType {
  if (!(schema instanceof z.ZodObject))
    throw new Error("Field envelopes require an object read schema");
  const fields: z.ZodRawShape = Object.fromEntries(
    Object.entries(storedFields).flatMap(([key, stored]) => {
      const effective = schema.shape[key]
        ? (publicReadFields[key] ?? schema.shape[key])
        : undefined;
      return effective ? [[key, lazyEnvelopeSchema(stored, effective)]] : [];
    }),
  );
  const ordinaryFields: z.ZodRawShape = Object.fromEntries(
    Object.entries(schema.shape)
      .filter(
        ([key]) =>
          key !== "fieldResolutions" &&
          key !== "storedProjectionVersions" &&
          key !== "derived" &&
          key !== "fields" &&
          !Object.hasOwn(fields, key),
      )
      .map(([key, value]) => [key, publicReadFields[key] ?? value]),
  );
  return z.object({ ...ordinaryFields, fields: z.object(fields) });
}

export type FieldEnvelope<
  S extends z.ZodType,
  V extends z.ZodType,
> = FieldEnvelopeValue<NonNullable<z.output<S>>, NonNullable<z.output<V>>>;

const readableFieldEnvelope = fieldEnvelope(z.unknown(), z.unknown());
export type ReadableFieldEnvelope = z.output<typeof readableFieldEnvelope>;
type ReadableResult = Pick<ReadableFieldEnvelope, "result">;
type PresentDecision<E extends ReadableResult> = Exclude<
  E["result"],
  { kind: "missing" }
>["decision"];
type PresentValue<E extends ReadableResult> = Extract<
  PresentDecision<E>["outcome"],
  { kind: "value" }
>["value"];

/** Missing and successful empty results remain distinguishable to renderers. */
export function fieldDecisionOf<E extends ReadableResult>(
  envelope: E,
): PresentDecision<E> | null;
export function fieldDecisionOf(envelope: ReadableResult) {
  return envelope.result.kind === "missing" ? null : envelope.result.decision;
}

/** Scalar/structured renderers use this; editors inspect the decision as well. */
export function fieldValueOf<E extends ReadableResult>(
  envelope: E,
): PresentValue<E> | null;
export function fieldValueOf(envelope: ReadableResult) {
  const decision = fieldDecisionOf(envelope);
  return decision?.outcome.kind === "value" ? decision.outcome.value : null;
}

const isObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Zod's record guard: plain objects, including cross-realm and null-prototype ones. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isObject(value)) return false;
  const constructor: unknown =
    "constructor" in value ? value.constructor : undefined;
  if (typeof constructor !== "function") return true;
  const prototype: unknown = constructor.prototype;
  return isObject(prototype) && Object.hasOwn(prototype, "isPrototypeOf");
}

/** The record's own `fields` map, without copying it through a schema. */
function recordFieldsOf(record: unknown): Record<string, unknown> | undefined {
  if (!isObject(record) || !("fields" in record)) return undefined;
  const fields: unknown = record.fields;
  return isPlainRecord(fields) ? fields : undefined;
}

type CachedEnvelope = {
  raw: unknown;
  envelope: ReadableFieldEnvelope | undefined;
};

/**
 * Parsed envelopes per `fields` map and key. Table cells read the same field
 * several times per mount; a raw member replaced in place misses the cache.
 */
const envelopeCache = new WeakMap<object, Map<string, CachedEnvelope>>();

/** Unknown records enter generic field renderers at this narrow parse boundary. */
export function fieldEnvelopeFor(
  record: unknown,
  field: string,
): ReadableFieldEnvelope | undefined {
  const fields = recordFieldsOf(record);
  if (!fields) return undefined;
  const raw = Object.hasOwn(fields, field) ? fields[field] : undefined;
  let byField = envelopeCache.get(fields);
  const cached = byField?.get(field);
  if (cached && cached.raw === raw) return cached.envelope;
  const parsed = readableFieldEnvelope.safeParse(raw);
  const envelope = parsed.success ? parsed.data : undefined;
  if (!byField) {
    byField = new Map();
    envelopeCache.set(fields, byField);
  }
  byField.set(field, { raw, envelope });
  return envelope;
}
