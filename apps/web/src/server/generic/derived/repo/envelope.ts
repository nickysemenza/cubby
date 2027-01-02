/** Public reads keep present assignment authority separate from cached decisions. */
import { classificationFieldRefusal } from "@cubby/schemas/classification-field-policy";
import type { Entity } from "@cubby/schemas/entity";
import {
  entityFieldByKey,
  entityFieldModels,
} from "@cubby/schemas/entity-fields";
import {
  fieldAssignmentOwnership,
  fieldAssignment,
  fieldDecision,
  fieldEnvelope,
  fieldResult,
  unwrapFieldEnvelope,
} from "@cubby/schemas/field-envelope";
import {
  fieldResolutionsSchema,
  type FieldResolution,
} from "@cubby/schemas/field-resolution";
import { z } from "zod";

import type {
  FieldReadContext,
  StoredDerivedRead,
} from "~/server/generic/derived/repo/read-context";

const assignmentSchema = fieldAssignment(z.unknown());
const decisionSchema = fieldDecision(z.unknown());
const resultSchema = fieldResult(z.unknown());
const envelopeSchema = fieldEnvelope(z.unknown(), z.unknown());
type Decision = z.output<typeof decisionSchema>;
type Result = z.output<typeof resultSchema>;
type Ownership = z.output<typeof fieldAssignmentOwnership>;

const EMPTY_RESOLUTIONS: Readonly<Record<string, FieldResolution>> = {};

const mutableKeysByEntity = new Map<Entity, ReadonlySet<string>>();
function mutableKeysFor(entity: Entity): ReadonlySet<string> {
  let set = mutableKeysByEntity.get(entity);
  if (!set) {
    set = new Set<string>(entityFieldModels[entity].update);
    mutableKeysByEntity.set(entity, set);
  }
  return set;
}

type FieldEnvelopeMeta = {
  fieldSchema: z.ZodType;
  computed: boolean;
  effectiveValueSchema: z.ZodType | undefined;
  sameValueSchema: boolean;
  acceptsValueFast: ((value: unknown) => boolean) | undefined;
};

const fieldEnvelopeMetaCache = new WeakMap<z.ZodType, FieldEnvelopeMeta>();

export function hasLiteralKind(option: unknown, expected: string): boolean {
  if (!(option instanceof z.ZodObject)) return false;
  const kind = option.shape.kind;
  if (kind instanceof z.ZodLiteral) return kind.values.has(expected);
  return kind instanceof z.ZodType && kind.safeParse(expected).success;
}

function sameCheckList(
  left: readonly unknown[] | undefined,
  right: readonly unknown[] | undefined,
): boolean {
  const a = left ?? [];
  const b = right ?? [];
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isSameValueSchema(
  stored: z.ZodType | undefined,
  effective: z.ZodType | undefined,
): boolean {
  if (!stored || !effective) return false;
  if (stored === effective) return true;
  if (stored.def.type !== effective.def.type) return false;
  if (!sameCheckList(stored.def.checks, effective.def.checks)) return false;
  if (stored instanceof z.ZodString && effective instanceof z.ZodString) {
    const leftFormat = "format" in stored.def ? stored.def.format : undefined;
    const rightFormat =
      "format" in effective.def ? effective.def.format : undefined;
    return leftFormat === rightFormat;
  }
  if (stored instanceof z.ZodNumber && effective instanceof z.ZodNumber) {
    return true;
  }
  if (stored instanceof z.ZodBoolean && effective instanceof z.ZodBoolean) {
    return true;
  }
  if (stored instanceof z.ZodEnum && effective instanceof z.ZodEnum) {
    if (stored.options.length !== effective.options.length) return false;
    for (let i = 0; i < stored.options.length; i += 1) {
      if (stored.options[i] !== effective.options[i]) return false;
    }
    return true;
  }
  if (stored instanceof z.ZodArray && effective instanceof z.ZodArray) {
    return (
      stored.element instanceof z.ZodType &&
      effective.element instanceof z.ZodType &&
      isSameValueSchema(stored.element, effective.element)
    );
  }
  return false;
}

function fastValuePredicate(
  schema: z.ZodType | undefined,
): ((value: unknown) => boolean) | undefined {
  if (!schema) return undefined;
  // `fieldValueSchema` attaches one `fieldValuePresent` check; extra checks
  // (regexes, min/max, formats) fall through to `sameValueSchema` or `safeParse`.
  const checks = schema.def.checks;
  if (checks && checks.length > 1) return undefined;
  if (schema instanceof z.ZodString) {
    if ("format" in schema.def && schema.def.format) return undefined;
    return (value) => typeof value === "string";
  }
  if (schema instanceof z.ZodNumber) {
    return (value) => typeof value === "number" && Number.isFinite(value);
  }
  if (schema instanceof z.ZodBoolean) {
    return (value) => typeof value === "boolean";
  }
  if (schema instanceof z.ZodEnum) {
    const allowed = new Set<unknown>(schema.options);
    return (value) => allowed.has(value);
  }
  if (
    schema instanceof z.ZodArray &&
    schema.element instanceof z.ZodString &&
    (!schema.element.def.checks || schema.element.def.checks.length === 0) &&
    !("format" in schema.element.def && schema.element.def.format)
  ) {
    return (value) =>
      Array.isArray(value) && value.every((item) => typeof item === "string");
  }
  return undefined;
}

function inspectFieldEnvelope(rawSchema: z.ZodType): FieldEnvelopeMeta {
  let meta = fieldEnvelopeMetaCache.get(rawSchema);
  if (meta) return meta;
  const fieldSchema = unwrapFieldEnvelope(rawSchema);
  let computed = false;
  let storedValueSchema: z.ZodType | undefined;
  let effectiveValueSchema: z.ZodType | undefined;
  if (fieldSchema instanceof z.ZodObject) {
    const current = fieldSchema.shape.current;
    if (current instanceof z.ZodObject) {
      const assignment = current.shape.assignment;
      computed = assignment instanceof z.ZodNull;
      const assignmentUnion =
        assignment instanceof z.ZodNullable ? assignment.unwrap() : assignment;
      if (assignmentUnion instanceof z.ZodDiscriminatedUnion) {
        const valueArm = assignmentUnion.options.find((option) =>
          hasLiteralKind(option, "value"),
        );
        if (
          valueArm instanceof z.ZodObject &&
          valueArm.shape.value instanceof z.ZodType
        ) {
          storedValueSchema = valueArm.shape.value;
        }
      }
    }
    const result = fieldSchema.shape.result;
    if (result instanceof z.ZodDiscriminatedUnion) {
      const liveArm = result.options.find((option) =>
        hasLiteralKind(option, "live"),
      );
      const decision =
        liveArm instanceof z.ZodObject ? liveArm.shape.decision : undefined;
      const outcome =
        decision instanceof z.ZodObject ? decision.shape.outcome : undefined;
      if (outcome instanceof z.ZodDiscriminatedUnion) {
        const valueArm = outcome.options.find((option) =>
          hasLiteralKind(option, "value"),
        );
        if (
          valueArm instanceof z.ZodObject &&
          valueArm.shape.value instanceof z.ZodType
        ) {
          effectiveValueSchema = valueArm.shape.value;
        }
      }
    }
  }
  meta = {
    fieldSchema,
    computed,
    effectiveValueSchema,
    sameValueSchema: isSameValueSchema(storedValueSchema, effectiveValueSchema),
    acceptsValueFast: fastValuePredicate(effectiveValueSchema),
  };
  fieldEnvelopeMetaCache.set(rawSchema, meta);
  return meta;
}

function resolutionDecision(
  resolution: FieldResolution,
  ownership: Ownership,
): Decision {
  const provenance: Decision["provenance"] =
    resolution.mode === "allocated"
      ? { kind: "allocated" }
      : resolution.mode === "explicit" || resolution.mode === "none"
        ? { kind: "own", ownership }
        : resolution.sourceEntity
          ? { kind: "inherited", source: resolution.sourceEntity }
          : resolution.value === null
            ? null
            : { kind: "default", source: null };
  if (
    resolution.mode === "allocated" &&
    resolution.value === null &&
    !resolution.emptyReason
  )
    throw new Error(
      "Empty allocated field requires an authoritative resolver decision",
    );
  return {
    outcome:
      resolution.value === null
        ? {
            kind: "empty",
            reason:
              resolution.emptyReason ??
              (resolution.mode === "none" ? "explicit_none" : "unset"),
          }
        : { kind: "value", value: resolution.value },
    provenance,
  };
}

type Assignment = z.output<typeof assignmentSchema>;
type Envelope = z.output<typeof envelopeSchema>;
type Field = ReturnType<typeof entityFieldByKey>;
type InputRow = FieldReadContext["raw"];

function currentAssignment({
  key,
  field,
  computed,
  assignments,
  currentAssignments,
  resolution,
  row,
  owner,
}: {
  key: string;
  field: Field;
  computed: boolean;
  assignments: InputRow;
  currentAssignments: Readonly<Record<string, Assignment>>;
  resolution: FieldResolution | undefined;
  row: InputRow;
  owner: Ownership;
}): Assignment | null {
  const storedValue = Object.hasOwn(assignments, key)
    ? assignments[key]
    : resolution
      ? resolution.storedValue
      : row[key];
  // An inherited collection can have a non-null storage sentinel (Project
  // sites use []). A failed reference lookup, by contrast, keeps its saved ID.
  const emptyCollection =
    Array.isArray(storedValue) &&
    storedValue.length === 0 &&
    Array.isArray(field?.resolution?.reset[key]);
  const nonePatch = field?.resolution?.none;
  const explicitNone =
    (emptyCollection && resolution?.mode === "none") ||
    (nonePatch != null &&
      Object.keys(nonePatch).length > 0 &&
      Object.entries(nonePatch).every(
        ([name, value]) =>
          JSON.stringify(
            Object.hasOwn(assignments, name) ? assignments[name] : row[name],
          ) === JSON.stringify(value),
      ));
  const savedAssignment = computed
    ? null
    : (currentAssignments[key] ??
      (explicitNone
        ? ({ kind: "none" } as const)
        : (resolution?.mode === "inherit" &&
              (emptyCollection || !Object.hasOwn(assignments, key))) ||
            storedValue === null ||
            storedValue === undefined
          ? ({ kind: "inherit" } as const)
          : ({
              kind: "value",
              value: storedValue,
              ownership: owner,
            } as const)));
  return savedAssignment?.kind === "value"
    ? { ...savedAssignment, ownership: owner }
    : savedAssignment;
}

function currentControls({
  assignment,
  preview,
  allocated,
  refused,
  computed,
  mutable,
  field,
  key,
  resolution,
}: {
  assignment: Assignment | null;
  preview: Result | undefined;
  allocated: boolean;
  refused: boolean;
  computed: boolean;
  mutable: ReadonlySet<string>;
  field: Field;
  key: string;
  resolution: FieldResolution | undefined;
}): Envelope["current"]["controls"] {
  // A fetched but stale counterfactual cannot be presented as a reset result.
  const validPreview =
    preview?.kind === "live"
      ? preview
      : preview?.kind === "cached" && preview.freshness === "fresh"
        ? { ...preview, freshness: "fresh" as const }
        : null;
  return allocated || refused || computed || !mutable.has(field?.key ?? key)
    ? {
        kind: "readonly",
        reason: allocated ? "allocated" : refused ? "not_allowed" : "computed",
      }
    : {
        kind: "editable",
        canSetNone: field?.resolution?.none != null,
        canConfirm: field?.resolution?.confirm != null,
        // Current explicit intent can reset before a derived resolution exists.
        // A loaded resolver still owns any explicit refusal.
        reset:
          (resolution?.canReset ??
            (assignment !== null && assignment.kind !== "inherit")) &&
          field?.resolution?.reset &&
          Object.keys(field.resolution.reset).length > 0
            ? {
                kind: "available",
                preview: validPreview
                  ? { kind: "ready", result: validPreview }
                  : { kind: "not_loaded" },
              }
            : { kind: "unavailable" },
      };
}

function ownValueResult({
  decision,
  owner,
  entity,
  key,
  meta,
  assignment,
  controls,
  resolution,
  row,
}: {
  decision: Decision | undefined;
  owner: Ownership;
  entity: Entity;
  key: string;
  meta: FieldEnvelopeMeta;
  assignment: Extract<Assignment, { kind: "value" }>;
  controls: Envelope["current"]["controls"];
  resolution: FieldResolution | undefined;
  row: InputRow;
}): Result {
  if (decision) {
    if (decision.provenance?.kind !== "own")
      throw new Error(
        `Own ${entity}.${key} requires matching own decision provenance`,
      );
    return {
      kind: "live",
      decision: {
        ...decision,
        provenance: { kind: "own", ownership: owner },
      },
    };
  }
  // When stored and effective share the same value schema (or a fast primitive
  // check accepts the own value), build the live result directly and let the
  // row's single final `schema.parse` validate the complete envelope once.
  const acceptsOwnValue = meta.sameValueSchema
    ? assignment.value !== null && assignment.value !== undefined
    : meta.acceptsValueFast
      ? meta.acceptsValueFast(assignment.value)
      : meta.effectiveValueSchema
        ? meta.effectiveValueSchema.safeParse(assignment.value).success
        : meta.fieldSchema.safeParse({
            current: { assignment, controls },
            result: {
              kind: "live",
              decision: {
                outcome: { kind: "value", value: assignment.value },
                provenance: { kind: "own", ownership: owner },
              },
            },
          }).success;
  if (acceptsOwnValue) {
    return {
      kind: "live",
      decision: {
        outcome: { kind: "value", value: assignment.value },
        provenance: { kind: "own", ownership: owner },
      },
    };
  }
  if (
    resolution &&
    (resolution.mode !== "explicit" ||
      JSON.stringify(resolution.storedValue) !==
        JSON.stringify(assignment.value))
  )
    throw new Error(
      `Own ${entity}.${key} requires an authoritative effective decision`,
    );
  const effective = resolution ? resolution.value : row[key];
  if (effective === null || effective === undefined)
    throw new Error(
      `Own ${entity}.${key} requires an authoritative effective value`,
    );
  return {
    kind: "live",
    decision: {
      outcome: { kind: "value", value: effective },
      provenance: { kind: "own", ownership: owner },
    },
  };
}

function effectiveResult({
  key,
  entity,
  resolution,
  owner,
  refused,
  assignment,
  controls,
  meta,
  row,
  read,
  decisions,
  results,
}: {
  key: string;
  entity: Entity;
  resolution: FieldResolution | undefined;
  owner: Ownership;
  refused: boolean;
  assignment: Assignment | null;
  controls: Envelope["current"]["controls"];
  meta: FieldEnvelopeMeta;
  row: InputRow;
  read: StoredDerivedRead | undefined;
  decisions: Readonly<Record<string, Decision>>;
  results: Readonly<Record<string, Result>>;
}): Result {
  // Own intent is decisive immediately; an old inherited cache cannot mask it.
  if (resolution?.mode === "allocated")
    return (
      results[key] ?? {
        kind: "live",
        decision: decisions[key] ?? resolutionDecision(resolution, owner),
      }
    );
  else if (refused)
    return {
      kind: "live",
      decision: {
        outcome: { kind: "empty", reason: "not_applicable" },
        provenance: null,
      },
    };
  else if (assignment?.kind === "none")
    return {
      kind: "live",
      decision: {
        outcome: { kind: "empty", reason: "explicit_none" },
        provenance: { kind: "own", ownership: owner },
      },
    };
  else if (
    assignment?.kind === "value" &&
    resolution?.mode === "inherit" &&
    JSON.stringify(resolution.storedValue) === JSON.stringify(assignment.value)
  )
    // Retain saved intent when the resolver cannot use its referenced source.
    return {
      kind: "live",
      decision: resolutionDecision(resolution, owner),
    };
  else if (assignment?.kind === "value") {
    return ownValueResult({
      decision: decisions[key],
      owner,
      entity,
      key,
      meta,
      assignment,
      controls,
      resolution,
      row,
    });
  } else if (read) {
    // Reset removes the old own decision immediately, even before invalidation arrives.
    const removedOverride =
      assignment?.kind === "inherit" &&
      (read.decision?.provenance?.kind === "own" ||
        read.decision?.provenance === null);
    return removedOverride
      ? decisions[key]
        ? { kind: "live", decision: decisions[key] }
        : { kind: "missing" }
      : read.resultExists && read.computedAt && read.decision
        ? {
            kind: "cached",
            decision: read.decision,
            computedAt: read.computedAt,
            freshness: read.stale ? "stale" : "fresh",
          }
        : { kind: "missing" };
  } else if (decisions[key]) return { kind: "live", decision: decisions[key] };
  else if (resolution)
    return {
      kind: "live",
      decision: resolutionDecision(
        {
          ...resolution,
          mode: resolution.mode === "none" ? "inherit" : resolution.mode,
        },
        owner,
      ),
    };
  else
    return {
      kind: "live",
      decision: {
        outcome:
          row[key] === null || row[key] === undefined
            ? { kind: "empty", reason: "unset" }
            : { kind: "value", value: row[key] },
        provenance: { kind: "computed" },
      },
    };
}

/**
 * All database inputs are page-batched by the caller. Reset previews are exact,
 * separately requested resolver results, never guesses from cached fallbacks.
 */
export function buildFieldEnvelopeRow<S extends z.ZodObject>({
  schema,
  entity,
  row,
  resolutions: suppliedResolutions,
  stored = new Map(),
  assignments = {},
  currentAssignments = {},
  decisions = {},
  results = {},
  resetPreviews = {},
  project,
}: {
  schema: S;
  /** Domain projections run before the final public-schema validation. */
  project?: (built: FieldReadContext["raw"]) => FieldReadContext["raw"];
  entity: Entity;
  row: FieldReadContext["raw"];
  resolutions?: Readonly<Record<string, FieldResolution>>;
  stored?: ReadonlyMap<string, StoredDerivedRead>;
  /** Current public stored values when hydration replaced the ordinary slot. */
  assignments?: FieldReadContext["raw"];
  currentAssignments?: Readonly<
    Record<string, z.output<typeof assignmentSchema>>
  >;
  /** Authoritative resolver outcomes for blocked/unset/mixed distinctions. */
  decisions?: Readonly<Record<string, Decision>>;
  /** A draft may expose an allocation rule before it has an evaluated result. */
  results?: Readonly<Record<string, Result>>;
  resetPreviews?: Readonly<Record<string, Result>>;
}): z.output<S> {
  const fieldSchemas = schema.shape.fields;
  if (!(fieldSchemas instanceof z.ZodObject))
    throw new Error(
      "Field envelope projection requires an object fields schema",
    );
  const resolutions =
    suppliedResolutions ??
    (row.fieldResolutions === undefined
      ? EMPTY_RESOLUTIONS
      : fieldResolutionsSchema.parse(row.fieldResolutions));
  const fields: Record<string, z.output<typeof envelopeSchema>> = {};
  const mutable = mutableKeysFor(entity);
  const currentPolicyRow =
    Object.keys(assignments).length > 0 ? { ...row, ...assignments } : row;
  const owner: Ownership = { kind: "record" };
  for (const key of Object.keys(fieldSchemas.shape)) {
    const field = entityFieldByKey(entity, key);
    const resolution = resolutions[key];
    const read = stored.get(key);
    const allocated = resolution?.mode === "allocated";
    const refused =
      resolution?.assignmentAllowed === false ||
      classificationFieldRefusal(entity, currentPolicyRow, key) !== null;
    const meta = inspectFieldEnvelope(fieldSchemas.shape[key]);
    const computed = meta.computed;
    const assignment = currentAssignment({
      key,
      field,
      computed,
      assignments,
      currentAssignments,
      resolution,
      row,
      owner,
    });
    const controls = currentControls({
      assignment,
      preview: resetPreviews[key],
      allocated,
      refused,
      computed,
      mutable,
      field,
      key,
      resolution,
    });
    const result = effectiveResult({
      key,
      entity,
      resolution,
      owner,
      refused,
      assignment,
      controls,
      meta,
      row,
      read,
      decisions,
      results,
    });
    fields[key] = {
      current: { assignment, controls },
      result,
    };
  }
  const built: Record<string, unknown> = { fields };
  for (const key of Object.keys(row)) {
    if (
      key !== "fieldResolutions" &&
      key !== "storedProjectionVersions" &&
      key !== "derived" &&
      key !== "fields" &&
      !Object.hasOwn(fields, key)
    ) {
      built[key] = row[key];
    }
  }
  return schema.parse(project ? project(built) : built);
}

/** A declared domain projection uses constructor facts; its assembled output is still unvalidated. */
export type FieldEnvelopeProjector = (
  input: Parameters<typeof buildFieldEnvelopeRow>[0] & {
    built: FieldReadContext["raw"];
  },
) => FieldReadContext["raw"];
