import { recordStage as kernelStage } from "@cubby/schemas/field-provenance";
import { kernelStageLabel } from "@cubby/schemas/field-envelope-presentation";
import { resolveDefaultContracts } from "./contracts.ts";
import {
  withEntityListMedia,
  withEntityDetailMedia,
} from "@cubby/schemas/entity-media-raw-read";
import type { RawReadSchemas } from "@cubby/schemas/entity-definitions/definition";
import {
  compiledFieldDisplay,
  indirectConnectionViews,
  resolveFieldDisplay,
  schemaAtReadPath,
  resolveRelationSectionPlans,
} from "./presentation.ts";
import { deriveBulkUpdateFields } from "./bulk.ts";
import { collectionArraySchema } from "@cubby/schemas/entity-collection";
import {
  servesKernelGet,
  hasGenericListOperation,
} from "./list-capabilities.ts";
import { humanize } from "@cubby/schemas/values/text-case";
import { parseRangeBounds } from "@cubby/schemas/values/filter";
import { compileEnumOptions } from "@cubby/schemas/values/enum-palette";
import {
  FILTER_KINDS,
  INHERITANCE_SOURCE_LABELS,
  INHERITANCE_SOURCES,
  inheritanceSourceKey,
  LIST_PHASE_LABELS,
  LIST_PHASES,
  PHASE_GROUPING_KEY,
} from "@cubby/schemas/entity-definitions/definition-constants";
import {
  defaultReadSchemas,
  parseEntityDeclarationMetadata,
} from "@cubby/schemas/entity-definitions/definition";
import { z } from "zod";
import { storedReference } from "@cubby/schemas/entity-definitions/field-policy";
import { entitySchema } from "@cubby/schemas/entity-core";
import {
  FILTER_ALL,
  FILTER_ANY,
  FILTER_NONE,
} from "@cubby/schemas/filter-sentinel-fields";
import { photoCategories } from "@cubby/schemas/compiler/photo-categories";
import type {
  EntityDeclarationMetadata,
  EntityFieldModelMetadata,
} from "@cubby/schemas/entity-definitions/definition";

import {
  EntityDeclarationError,
  objectValue,
  required,
  stringValue,
  booleanValue,
} from "./declaration-types.ts";
import {
  compileDataQuality,
  validateDataQualityDeclarations,
} from "./data-quality.ts";
import { compileEntityTable } from "./table-storage.ts";
import { compileListFields, humanizeAttributeLabel } from "./list-fields.ts";
import { validateClassificationPolicies } from "./classification-policies.ts";
import { deriveInverseRelations, deriveRelationSections } from "./derive.ts";
import { isCountedRelation } from "@cubby/schemas/record-page";
import { resolveRecordPage } from "./record-page.ts";
import { inEntityGraph } from "./declaration-types.ts";
import {
  isCollectionReport,
  isOperatorSlot,
  reportSlot,
} from "@cubby/schemas/entity-report-slots";
import {
  type CompiledEntity,
  dateRangeBounds,
  type DeclarationObject,
  type DeclarationValue,
  type EntityField,
  type EntityFieldModel,
  type EntityPorts,
  type EntityStorageField,
  type FilterDescriptor,
  type RelationMutation,
} from "./declaration-types.ts";
import {
  compilePresentation,
  validateRelationSections,
} from "./presentation.ts";
import { browserRoutes } from "./render/routes.ts";

const SENTINELS = new Set([FILTER_ANY, FILTER_NONE]);

/** Dotted keys, each with optional `[n]` index / `[]` projection segments. */
const DISPLAY_READ_PATH =
  /^[A-Za-z_]\w*(?:\[\d*\])*(?:\.[A-Za-z_]\w*(?:\[\d*\])*)*$/u;

/** A `<field>Presence` filter field reads as "<Field> present". */
const PRESENCE_SUFFIX = /Presence$/u;

const inferredFieldLabel = (key: string, isReference: boolean): string => {
  if (PRESENCE_SUFFIX.test(key))
    return `${inferredFieldLabel(key.replace(PRESENCE_SUFFIX, ""), false)} present`;
  return humanizeAttributeLabel(isReference ? key.replace(/Id$/u, "") : key);
};

/** Preserve the explicitly named declaration exceptions for the catalog. */
function collectEntityOverrides(
  raw: DeclarationObject,
): CompiledEntity["overrides"] {
  const overrides: { path: string; value: string }[] = [];
  // A declaration includes Zod schemas, so only plain JSON metadata is traversed.
  const visit = (value: DeclarationValue, path: string) => {
    if (Array.isArray(value)) {
      for (const [index, item] of value.entries()) {
        const key =
          item !== null &&
          typeof item === "object" &&
          "key" in item &&
          typeof item.key === "string"
            ? item.key
            : String(index);
        visit(item, `${path}[${key}]`);
      }
    } else if (
      value !== null &&
      typeof value === "object" &&
      Object.getPrototypeOf(value) === Object.prototype
    ) {
      for (const [key, item] of Object.entries(value)) {
        const nextPath = path ? `${path}.${key}` : key;
        if (/Overrides?$/u.test(key) && item !== undefined) {
          const serialized = JSON.stringify(item);
          if (serialized === undefined)
            throw new EntityDeclarationError(
              `${nextPath} cannot be shown in the entity catalog.`,
            );
          overrides.push({ path: nextPath, value: serialized });
        } else {
          visit(item, nextPath);
        }
      }
    }
  };
  visit(raw, "");
  return overrides;
}

const compileEditIntents = (
  value: NonNullable<EntityDeclarationMetadata["model"]>["intents"],
  fieldKeys: readonly string[],
  context: string,
): EntityFieldModel["intents"] => {
  if (value === undefined) return null;
  const editorFields = value.editorFields ?? [];
  const allowed = new Set([...fieldKeys, ...editorFields]);
  for (const [intent, keys] of Object.entries(value.fields)) {
    for (const key of keys) {
      if (!allowed.has(key))
        throw new EntityDeclarationError(
          `${context}.fields.${intent} references undeclared field ${key}.`,
        );
    }
    if (new Set(keys).size !== keys.length)
      throw new EntityDeclarationError(
        `${context}.fields.${intent} lists a field twice.`,
      );
  }
  for (const operation of ["create", "update"] as const) {
    for (const intent of value[operation]) {
      if (!Object.hasOwn(value.fields, intent))
        throw new EntityDeclarationError(
          `${context}.${operation} names undeclared intent ${intent}.`,
        );
    }
  }
  for (const [intent, keys] of Object.entries(value.required)) {
    const intentFields = value.fields[intent];
    if (intentFields === undefined)
      throw new EntityDeclarationError(
        `${context}.required names undeclared intent ${intent}.`,
      );
    for (const key of keys) {
      if (!intentFields.includes(key))
        throw new EntityDeclarationError(
          `${context}.required.${intent} names ${key}, which the intent does not edit.`,
        );
    }
  }
  return {
    fields: value.fields,
    create: value.create,
    update: value.update,
    editorFields,
    required: value.required,
  };
};

/**
 * `control.suggest` fields are decision-tier auto-fill targets: the
 * target's shape must be something the field-suggest registry can resolve,
 * every `basis` key must be a real model field on the same entity (not an
 * `editorFields` pseudo-field, since detail/table/bulk surfaces only have
 * model data), and the basis -> target edges across an entity's suggest
 * fields must stay acyclic so one request can resolve them in dependency
 * order.
 */
const isValidSuggestTarget = (
  field: EntityField,
  mode: "fill" | "prune",
): boolean =>
  mode === "prune"
    ? field.kind === "text-array"
    : (field.kind === "enum" && field.control?.kind === "select") ||
      (field.reference !== null && !field.reference.multiple) ||
      (field.kind === "text" && field.nullable);

const validateSuggestField = (
  field: EntityField,
  fieldKeys: ReadonlySet<string>,
  context: string,
): void => {
  const fieldContext = `${context}.${field.key}.control.suggest`;
  const mode = field.control?.suggest?.mode ?? "fill";
  if (
    field.control?.suggest?.allowNone &&
    (field.kind !== "enum" || mode !== "fill")
  )
    throw new EntityDeclarationError(
      `${fieldContext}.allowNone is only supported on fill-mode enum targets.`,
    );
  if (!isValidSuggestTarget(field, mode))
    throw new EntityDeclarationError(
      mode === "prune"
        ? `${fieldContext} prune target must be a text-array field.`
        : `${fieldContext} target must be a select-controlled enum, a singular (non-multiple) reference, or a nullable text field.`,
    );
  for (const key of field.control?.suggest?.basis ?? []) {
    // A prune target judges its own current entries and is therefore an
    // implicit self-basis; naming itself explicitly stays an error.
    if (key === field.key)
      throw new EntityDeclarationError(
        `${fieldContext}.basis cannot name its own field (${key}).`,
      );
    if (!fieldKeys.has(key))
      throw new EntityDeclarationError(
        `${fieldContext}.basis references ${key}, which is not a model field on this entity.`,
      );
  }
};

const validateFieldSuggestions = (
  fields: readonly EntityField[],
  context: string,
): void => {
  const fieldKeys = new Set(fields.map((field) => field.key));
  const suggestFields = fields.filter(
    (field) => field.control?.suggest != null,
  );
  if (suggestFields.length === 0) return;
  for (const field of suggestFields)
    validateSuggestField(field, fieldKeys, context);
  // Edge basisKey -> targetKey only when basisKey is itself a suggest
  // target: the server resolves that basis value from the same request, so
  // it must be reachable before `field.key` resolves.
  const suggestKeys = new Set(suggestFields.map((field) => field.key));
  const adjacency = new Map<string, string[]>();
  for (const field of suggestFields) {
    for (const key of field.control?.suggest?.basis ?? []) {
      if (!suggestKeys.has(key)) continue;
      const edges = adjacency.get(key) ?? [];
      edges.push(field.key);
      adjacency.set(key, edges);
    }
  }
  const UNVISITED = 0;
  const IN_PROGRESS = 1;
  const DONE = 2;
  const state = new Map<string, 0 | 1 | 2>();
  const path: string[] = [];
  const visit = (key: string): void => {
    state.set(key, IN_PROGRESS);
    path.push(key);
    for (const next of adjacency.get(key) ?? []) {
      const nextState = state.get(next) ?? UNVISITED;
      if (nextState === IN_PROGRESS) {
        const cycleStart = path.indexOf(next);
        const cycle = [...path.slice(cycleStart), next].join(" -> ");
        throw new EntityDeclarationError(
          `${context} control.suggest basis graph has a cycle: ${cycle}.`,
        );
      }
      if (nextState === UNVISITED) visit(next);
    }
    path.pop();
    state.set(key, DONE);
  };
  for (const key of suggestKeys) {
    if ((state.get(key) ?? UNVISITED) === UNVISITED) visit(key);
  }
};

const compileFieldProvenance = (
  field: EntityFieldModelMetadata["fields"][number],
  fieldContext: string,
  relations: EntityDeclarationMetadata["relations"],
): EntityField["provenance"] => {
  if (field.reference !== null) {
    return {
      kind: "reference",
      sources: [
        { entity: field.reference.entity, label: null, relation: null },
      ],
    };
  }
  if (field.provenance === null) return null;
  return {
    kind: field.provenance.kind,
    sources: field.provenance.sources.map((source) => {
      if ("label" in source) {
        return { entity: null, label: source.label, relation: null };
      }
      const relation =
        source.relation === null
          ? null
          : relations.find((candidate) => candidate.key === source.relation);
      if (source.relation !== null && relation === undefined)
        throw new EntityDeclarationError(
          `${fieldContext}.provenance source names undeclared relation ${source.relation}.`,
        );
      if (relation != null && relation.target !== source.entity)
        throw new EntityDeclarationError(
          `${fieldContext}.provenance relation ${source.relation} targets ${relation.target}, not ${source.entity}.`,
        );
      return {
        entity: source.entity,
        label: null,
        relation: source.relation,
      };
    }),
  };
};

/**
 * `model.derived`: a key names a list field that is not a table column, or the
 * value a stored field lists by when its column is not that value (a
 * reference ordered by its effective record's name, `tags` by its first tag).
 * A stored field's filters stay on its column, so only a `type` or `via`
 * entry may name one. Enum values declare options; a filter-only predicate
 * always declares its reason.
 */
const compileDerived = (
  derived: EntityFieldModelMetadata["derived"],
  storageKeys: readonly string[],
  context: string,
): EntityFieldModel["derived"] => {
  for (const [key, entry] of Object.entries(derived)) {
    const derivedContext = `${context}.derived.${key}`;
    if ("fromResult" in entry && entry.fromResult && entry.stored)
      throw new EntityDeclarationError(
        `${derivedContext} cannot both compute a value and project another result.`,
      );
    if ("predicate" in entry && storageKeys.includes(key))
      throw new EntityDeclarationError(
        `${derivedContext} names a stored column; a filter-only predicate needs its own key.`,
      );
    if (
      "type" in entry &&
      (entry.type === "enum") !== (entry.options !== undefined)
    )
      throw new EntityDeclarationError(
        `${derivedContext} declares options exactly when its type is enum.`,
      );
  }
  return derived;
};

/** `model.hierarchy`: a single, non-multiple self-reference. */
const compileHierarchy = (
  hierarchy: EntityFieldModelMetadata["hierarchy"],
  fields: readonly EntityField[],
  entityKey: string,
  context: string,
): EntityFieldModel["hierarchy"] => {
  if (hierarchy === undefined) return null;
  const parent = fields.find((field) => field.key === hierarchy.parentField);
  if (parent?.reference?.entity !== entityKey || parent.reference.multiple)
    throw new EntityDeclarationError(
      `${context}.hierarchy.parentField ${hierarchy.parentField} must be a single reference to ${entityKey}.`,
    );
  return hierarchy;
};

/**
 * Compiles a declared `model.sort` roster: every `fields`/`default`
 * cross-reference. A roster entry is a model field, a `model.derived` key,
 * or a `related:<view>` related-view column; cardinality and filter-only
 * rejections need the other entities and run in `compileListFields`.
 */
const compileSort = (
  sortValue: EntityFieldModelMetadata["sort"],
  fieldKeys: readonly string[],
  derived: EntityFieldModel["derived"],
  fields: EntityField[],
  context: string,
): EntityFieldModel["sort"] => {
  if (sortValue === undefined) return null;
  const sortContext = `${context}.sort`;
  const [first, ...rest] = sortValue.fields;
  if (first === undefined)
    throw new EntityDeclarationError(`${sortContext}.fields is empty.`);
  const defaultField = sortValue.default ?? first;
  for (const key of sortValue.fields) {
    if (
      fieldKeys.includes(key) ||
      Object.hasOwn(derived, key) ||
      /^related:[a-z][A-Za-z]*\.[a-z][A-Za-z-]*$/.test(key)
    )
      continue;
    throw new EntityDeclarationError(
      `${sortContext}.fields references undeclared field ${key}.`,
    );
  }
  if (!sortValue.fields.includes(defaultField))
    throw new EntityDeclarationError(
      `${sortContext}.default ${defaultField} must be one of sort.fields.`,
    );
  return {
    fields: [first, ...rest] as const,
    default: defaultField,
    direction:
      sortValue.direction ??
      (["text", "enum"].includes(
        fields.find((field) => field.key === defaultField)?.kind ?? "",
      )
        ? "asc"
        : "desc"),
  };
};

const storedFieldExplanation = (
  field: EntityFieldModelMetadata["fields"][number],
  storage: EntityFieldModelMetadata["storage"],
  entityKey: string,
  key: string,
): EntityField["explanation"] => {
  if (
    !field.display.detail ||
    field.validation.read === null ||
    field.control === null ||
    !storage.some((entry) => entry.key === key)
  )
    return null;
  return {
    ruleId: `${entityKey}.${key}`,
    version: 1,
    description: "Stored directly on this record.",
    resolver: "field",
    readPath: field.readKey ?? key,
  };
};

const effectiveReadKey = (field: EntityFieldModelMetadata["fields"][number]) =>
  field.readKey === undefined
    ? field.validation.read === null
      ? null
      : field.key
    : field.readKey;

const validateFieldOverrides = (
  field: EntityFieldModelMetadata["fields"][number],
  context: string,
  titleField: string,
  index: number,
) => {
  if (field.display.columnBar && field.kind !== "number")
    throw new EntityDeclarationError(
      `${context}.display.columnBar requires a numeric field.`,
    );
  if (field.display.columnGroup && field.display.standard)
    throw new EntityDeclarationError(
      `${context}.display.columnGroup cannot group a structural identity column.`,
    );
  const key = field.key;
  const inferredLabel = inferredFieldLabel(key, field.reference !== null);
  if (field.label === inferredLabel)
    throw new EntityDeclarationError(
      `${context}.label is redundant with the inferred label.`,
    );
  if (
    field.readKey !== undefined &&
    field.readKey === (field.validation.read === null ? null : key)
  )
    throw new EntityDeclarationError(
      `${context}.readKey is redundant with the declared read schema.`,
    );
  if (field.display.columnId === key)
    throw new EntityDeclarationError(
      `${context}.display.columnId is redundant with the field key.`,
    );
  if (
    field.display.listOrder ===
    (effectiveReadKey(field) === titleField ? 0 : index + 1)
  )
    throw new EntityDeclarationError(
      `${context}.display.listOrder is redundant with model order.`,
    );
};

export const unwrapZodSchema = (input: z.core.$ZodType): z.core.$ZodType => {
  let schema = input;
  while (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodPrefault
  )
    schema = schema.unwrap();
  return schema;
};

const unwrapFieldSchema = (input: z.ZodType): z.ZodType =>
  z.instanceof(z.ZodType).parse(unwrapZodSchema(input));

const validateEnumField = (
  field: EntityFieldModelMetadata["fields"][number],
  fieldContext: string,
): void => {
  for (const options of [field.control?.options, field.display.valueOptions]) {
    if ((options?.filter((option) => option.quiet).length ?? 0) > 1)
      throw new EntityDeclarationError(
        `${fieldContext}: at most one option can be quiet.`,
      );
  }
  if (
    field.kind === "enum" &&
    (field.validation.read !== null ||
      field.control?.options ||
      field.display.valueOptions)
  ) {
    const options = field.control?.options ?? field.display.valueOptions ?? [];
    const read =
      field.validation.read !== null
        ? unwrapFieldSchema(field.validation.read)
        : null;
    if (options.length === 0)
      throw new EntityDeclarationError(
        `${fieldContext}: declare enum options and presentation.`,
      );
    if (read instanceof z.ZodEnum) {
      const expected = [...read.options].sort((left, right) => {
        const a = String(left);
        const b = String(right);
        return a < b ? -1 : a > b ? 1 : 0;
      });
      const actual = options.map((option) => option.value).sort();
      if (
        expected.length !== actual.length ||
        expected.some((value, position) => value !== actual[position])
      )
        throw new EntityDeclarationError(
          `${fieldContext}.options must label exactly ${expected.join(", ")}.`,
        );
    }
  }
};

/** Retained scheduling references must be real UUID leaves of a checked result. */
const validateFanoutSelections = (
  model: EntityFieldModelMetadata,
  context: string,
) => {
  for (const [key, entry] of Object.entries(model.derived))
    if (
      "stored" in entry &&
      entry.stored?.inputs.some((input) => input.selection)
    )
      throw new EntityDeclarationError(
        `${context}.derived.${key}: selection requires a resultSchema in model.stored.`,
      );
  for (const [key, stored] of Object.entries(model.stored)) {
    for (const input of stored.inputs) {
      if (!input.selection) continue;
      const retained = input.selection.retained;
      const path = retained.array.join(".");
      const array = stored.resultSchema
        ? schemaAtReadPath(stored.resultSchema, path)
        : null;
      const reference = stored.resultSchema
        ? schemaAtReadPath(stored.resultSchema, `${path}[].${retained.key}`)
        : null;
      if (
        stored.publishes !== "derivedValue" ||
        !(array instanceof z.ZodArray) ||
        !reference ||
        reference._zod.def.type !== "string" ||
        z.toJSONSchema(reference).format !== "uuid"
      )
        throw new EntityDeclarationError(
          `${context}.stored.${key}: selection must name an array of UUID references in a derivedValue resultSchema.`,
        );
    }
  }
};

const compileModelFields = (
  model: EntityFieldModelMetadata,
  relations: EntityDeclarationMetadata["relations"],
  entityKey: string,
  titleField: string,
  readSchemas: RawReadSchemas,
): EntityField[] =>
  model.fields.map((field, index): EntityField => {
    const fieldContext = `${entityKey}.${field.key}`;
    const key = field.key;
    validateFieldOverrides(field, fieldContext, titleField, index);
    validateEnumField(field, fieldContext);
    if (field.display.columnId !== null && !field.display.columnId.trim())
      throw new EntityDeclarationError(
        `${fieldContext}.display.columnId must not be blank.`,
      );
    if (field.reference !== null && field.provenance !== null)
      throw new EntityDeclarationError(
        `${fieldContext} cannot declare provenance for a reference field.`,
      );
    const provenance = compileFieldProvenance(field, fieldContext, relations);
    const derivedField = model.derived[key];
    const projection =
      derivedField && "fromResult" in derivedField
        ? derivedField.fromResult
        : undefined;
    const compiled: EntityField = {
      key,
      kind: field.kind,
      dateRange: field.dateRange,
      nullable: field.nullable,
      label: field.label ?? inferredFieldLabel(key, field.reference !== null),
      description: field.description,
      readKey: effectiveReadKey(field),
      storedKey: field.storedKey ?? null,
      storedPath: field.storedPath ?? null,
      ...(field.storedProjection ? { storedProjection: true as const } : {}),
      ...(projection
        ? {
            storedKey: projection.key,
            storedPath: projection.path,
          }
        : {}),
      reference: field.reference,
      provenance,
      // Left undefined (so not emitted) unless declared, like detailLabelPath.
      collection:
        field.collection ??
        (collectionArraySchema(field.validation.update)
          ? { key: "value" }
          : undefined),
      explanation:
        field.explanation ??
        (provenance?.kind === "derived"
          ? {
              ruleId: `${entityKey}.${key}`,
              version: 1,
              description:
                field.description ??
                `Derived from ${provenance.sources.map((source) => source.label ?? source.relation ?? source.entity).join(" and ")}.`,
              resolver: "field",
              ...(field.display.readPath
                ? { readPath: field.display.readPath }
                : {}),
            }
          : storedFieldExplanation(field, model.storage, entityKey, key)),
      resolution: field.resolution,
      control:
        field.control === null
          ? null
          : {
              ...field.control,
              options: field.control.options
                ? compileEnumOptions(
                    field.control.options,
                    {
                      role: field.display.optionRole,
                      color: field.display.optionColor,
                      glyph: field.display.optionGlyph,
                    },
                    `${entityKey}.${key}`,
                  )
                : field.control.options,
            },
      display: compiledFieldDisplay(field.display, {
        detailOrder: effectiveReadKey(field) === titleField ? 0 : index + 1,
        listOrder:
          field.display.listOrder ??
          (effectiveReadKey(field) === titleField ? 0 : index + 1),
        valueOptions: field.display.valueOptions
          ? compileEnumOptions(
              field.display.valueOptions,
              {
                role: field.display.optionRole,
                color: field.display.optionColor,
                glyph: field.display.optionGlyph,
              },
              `${entityKey}.${key}`,
            )
          : null,
      }),
      validation: field.validation,
    };
    const companion = model.fields.some(
      (other) =>
        other.key !== key &&
        [
          other.display.labelPath,
          other.display.detailLabelPath,
          other.display.itemsPath,
        ].some((path) => path != null && path === compiled.readKey),
    );
    return resolveFieldDisplay(
      compiled,
      field.display,
      readSchemas,
      entityKey,
      companion,
    );
  });

const validateStoredSuggestionFields = (
  fields: readonly EntityField[],
  storage: EntityFieldModelMetadata["storage"],
  entityKey: string,
  context: string,
): void => {
  const isStored = (key: string): boolean =>
    storage.some((entry) => entry.key === key);
  for (const field of fields) {
    if ((field.storedPath || field.storedProjection) && !field.storedKey)
      throw new EntityDeclarationError(
        `${context}.${field.key}: storedPath and storedProjection require a storedKey.`,
      );

    const suggest = field.control?.suggest;
    if (!suggest) continue;
    if (!isStored(field.key) && !suggest.backedBy?.length)
      throw new EntityDeclarationError(
        `${context}.${field.key}.control.suggest derived target must declare backedBy.`,
      );
    for (const backing of suggest.backedBy ?? []) {
      if ("entity" in backing) {
        if (backing.entity === entityKey && !isStored(backing.column))
          throw new EntityDeclarationError(
            `${context}.${field.key}.control.suggest.backedBy column ${backing.column} is not stored on ${entityKey}.`,
          );
        if (!isStored(backing.via))
          throw new EntityDeclarationError(
            `${context}.${field.key}.control.suggest.backedBy via ${backing.via} is not stored on ${entityKey}.`,
          );
      } else if (!isStored(backing.column)) {
        throw new EntityDeclarationError(
          `${context}.${field.key}.control.suggest.backedBy column ${backing.column} is not stored on ${entityKey}.`,
        );
      }
    }
  }
};

function validateFieldDisplayCell(field: EntityField, context: string): void {
  const cell = field.display.cell;
  if (cell === undefined) return;
  if (!field.display.list)
    throw new EntityDeclarationError(
      `${context}.${field.key}.display.cell requires display.list.`,
    );
  const path =
    cell.kind === "money"
      ? (["tooltipPath", cell.tooltipPath] as const)
      : cell.kind === "count"
        ? (["denominatorPath", cell.denominatorPath] as const)
        : null;
  if (path?.[1] !== undefined && !DISPLAY_READ_PATH.test(path[1]))
    throw new EntityDeclarationError(
      `${context}.${field.key}.display.cell.${path[0]} "${path[1]}" must be dotted keys with optional [n] or [] segments.`,
    );
}

const validateModelFieldDisplays = (
  fields: readonly EntityField[],
  context: string,
): void => {
  const displayedColumnIds = new Set<string>();
  for (const field of fields) {
    const listRenderer = field.display.renderer?.list ?? null;
    const detailRenderer = field.display.renderer?.detail ?? null;
    if (listRenderer !== null && !field.display.list) {
      throw new EntityDeclarationError(
        `${context}.${field.key}.display.renderer.list requires display.list.`,
      );
    }
    if (detailRenderer !== null && !field.display.detail) {
      throw new EntityDeclarationError(
        `${context}.${field.key}.display.renderer.detail requires display.detail.`,
      );
    }
    validateFieldDisplayCell(field, context);
    const readPath = field.display.readPath;
    if (readPath !== null) {
      if (!DISPLAY_READ_PATH.test(readPath))
        throw new EntityDeclarationError(
          `${context}.${field.key}.display.readPath "${readPath}" must be dotted keys with optional [n] or [] segments.`,
        );
      if (
        !field.display.list &&
        !field.display.detail &&
        !field.control?.suggest
      )
        throw new EntityDeclarationError(
          `${context}.${field.key}.display.readPath requires a display surface or suggestion consumer.`,
        );
    }
    const labelPath = field.display.labelPath;
    if (labelPath !== null) {
      if (!DISPLAY_READ_PATH.test(labelPath))
        throw new EntityDeclarationError(
          `${context}.${field.key}.display.labelPath "${labelPath}" must be dotted keys with optional [n] or [] segments.`,
        );
      if (!field.display.list && !field.display.detail)
        throw new EntityDeclarationError(
          `${context}.${field.key}.display.labelPath requires display.list or display.detail.`,
        );
    }
    for (const [name, path] of [
      ["detailLabelPath", field.display.detailLabelPath],
      ["itemsPath", field.display.itemsPath],
    ] as const) {
      if (path === null || path === undefined) continue;
      if (!DISPLAY_READ_PATH.test(path))
        throw new EntityDeclarationError(
          `${context}.${field.key}.display.${name} "${path}" must be dotted keys with optional [n] or [] segments.`,
        );
      if (!field.display.detail)
        throw new EntityDeclarationError(
          `${context}.${field.key}.display.${name} requires display.detail.`,
        );
    }
    const standard = field.display.standard;
    if (
      standard !== null &&
      (!field.display.list ||
        field.kind !== (standard === "name" ? "text" : "json") ||
        field.readKey !== (standard === "name" ? "name" : "images") ||
        (field.display.columnId ?? field.key) !==
          (standard === "image" ? "images" : standard))
    ) {
      throw new EntityDeclarationError(
        `${context}.${field.key} has an incompatible standard display column.`,
      );
    }
    if (!field.display.list) continue;
    const columnId = field.display.columnId ?? field.key;
    if (displayedColumnIds.has(columnId)) {
      throw new EntityDeclarationError(
        `${context} declares duplicate display column ${columnId}.`,
      );
    }
    displayedColumnIds.add(columnId);
  }
};

const compileModelStorage = (
  storage: EntityFieldModelMetadata["storage"],
  fields: readonly EntityField[],
  context: string,
): EntityStorageField[] =>
  storage.map((field): EntityStorageField => {
    const fieldContext = `${context}.fields[${field.key}].column`;
    const key = field.key;
    const declared = fields.find((candidate) => candidate.key === key);
    if (!declared)
      throw new EntityDeclarationError(
        `${context}.fields must include ${key} for the automatic table column.`,
      );
    if ("enum" in field && field.enum !== undefined && declared.kind !== "enum")
      throw new EntityDeclarationError(
        `${fieldContext}.enum requires an enum field.`,
      );
    if (
      (field.specialized === "minor-unit-money" ||
        field.specialized === "bigint") &&
      declared.kind !== "number"
    )
      throw new EntityDeclarationError(
        `${fieldContext}: ${field.specialized} requires a number field.`,
      );
    const defaultKind =
      field.default ??
      (key === "id"
        ? "generated"
        : key === "createdAt" || key === "updatedAt"
          ? "now"
          : field.defaultValue !== undefined
            ? "literal"
            : "none");
    const defaultValue = field.defaultValue ?? null;
    if (defaultKind === "literal" && field.defaultValue === undefined)
      throw new EntityDeclarationError(
        `${fieldContext}.defaultValue is required for a literal default.`,
      );
    return {
      key,
      column: field.specialized === "minor-unit-money" ? `${key}Minor` : key,
      kind: declared.kind,
      nullable: field.nullable ?? declared.nullable,
      default: defaultKind,
      defaultValue,
      reference: storedReference(field.reference, declared),
      referenceOptions:
        "referenceOptions" in field ? field.referenceOptions : undefined,
      defaultSql: "defaultSql" in field ? field.defaultSql : undefined,
      type: "type" in field ? field.type : undefined,
      enumValues: "enum" in field ? field.enum?.values : undefined,
      specialized: field.specialized ?? null,
    };
  });

const validateRecordSources = (
  stored: EntityFieldModelMetadata["stored"],
  fields: readonly EntityField[],
  storageKeys: readonly string[],
  context: string,
): void => {
  for (const [key, declaration] of Object.entries(stored)) {
    const source = declaration.recordSource;
    if (!source) continue;
    if (declaration.publishes !== "ownTable")
      throw new EntityDeclarationError(
        `${context}.stored.${key}.recordSource requires ownTable publication.`,
      );
    for (const column of [
      source.value,
      source.computedAt,
      source.freshAt,
    ].filter((value) => value !== undefined))
      if (!storageKeys.includes(column))
        throw new EntityDeclarationError(
          `${context}.stored.${key}.recordSource names an unstored field: ${column}.`,
        );
    for (const column of [source.computedAt, source.freshAt].filter(
      (value) => value !== undefined,
    ))
      if (fields.find((field) => field.key === column)?.kind !== "timestamp")
        throw new EntityDeclarationError(
          `${context}.stored.${key}.recordSource requires a timestamp: ${column}.`,
        );
  }
};

const validateStoredFieldProjections = (
  model: EntityFieldModelMetadata,
  fields: readonly EntityField[],
  context: string,
): void => {
  for (const field of fields) {
    if (!field.storedKey) continue;
    const declaration = model.derived[field.storedKey];
    if (
      model.stored[field.storedKey]?.publishes !== "derivedValue" &&
      !model.stored[field.storedKey]?.recordSource &&
      !(declaration && "stored" in declaration && declaration.stored)
    )
      throw new EntityDeclarationError(
        `${context}.${field.key}.storedKey must name a published stored derived value: ${field.storedKey}.`,
      );
    if (field.storedPath) {
      const source = model.stored[field.storedKey];
      const resultSchema = source?.resultSchema;
      if (!resultSchema)
        throw new EntityDeclarationError(
          `${context}.${field.key}: fromResult requires a resultSchema on ${field.storedKey}.`,
        );
      let schema: z.ZodType = resultSchema;
      for (const segment of field.storedPath) {
        const parent = unwrapFieldSchema(schema);
        const child =
          parent instanceof z.ZodObject ? parent.shape[segment] : undefined;
        if (child === undefined)
          throw new EntityDeclarationError(
            `${context}.${field.key}: fromResult path ${field.storedPath.join(".")} is not in ${field.storedKey}.`,
          );
        schema = child;
      }
      schema = unwrapFieldSchema(schema);
      const entry = model.derived[field.key];
      const expected = entry && "type" in entry ? entry.type : null;
      if (
        (expected === "number" && !(schema instanceof z.ZodNumber)) ||
        ((expected === "text" || expected === "date") &&
          schema.def.type !== "string") ||
        (expected === "boolean" && !(schema instanceof z.ZodBoolean))
      )
        throw new EntityDeclarationError(
          `${context}.${field.key}: fromResult does not match the declared ${expected} projection.`,
        );
    }
  }
};

const validateResearchFillFields = (
  research: EntityFieldModelMetadata["research"],
  fields: readonly EntityField[],
  update: readonly string[],
  storageKeys: readonly string[],
  context: string,
): void => {
  if (research) {
    const { fillFields } = research;
    if (new Set(fillFields).size !== fillFields.length)
      throw new EntityDeclarationError(
        `${context}.research.fillFields contains duplicates.`,
      );
    for (const key of fillFields) {
      const field = fields.find((candidate) => candidate.key === key);
      if (!field || !update.includes(key) || !storageKeys.includes(key))
        throw new EntityDeclarationError(
          `${context}.research.fillFields ${key} must be an ordinary stored update field.`,
        );
      if (
        !(field.kind === "text" && field.reference === null) &&
        !(
          field.kind === "identifier" &&
          field.reference !== null &&
          !field.reference.multiple
        )
      )
        throw new EntityDeclarationError(
          `${context}.research.fillFields ${key} must be text or a single entity reference.`,
        );
    }
  }
};

const validateFieldExposure = (
  model: Pick<
    EntityFieldModel,
    "fields" | "storage" | "create" | "update" | "output"
  >,
  storageKeys: readonly string[],
  context: string,
): void => {
  const { fields, storage, create, update, output } = model;
  const storedFields = new Set(storageKeys);
  const claimedDates = new Set<string>();
  for (const field of fields) {
    if ((field.kind === "dateRange") !== (field.dateRange !== null))
      throw new EntityDeclarationError(
        `${context}.${field.key} must declare dateRange exactly for dateRange fields.`,
      );
    if (field.dateRange === null) continue;
    for (const key of [field.dateRange.start, field.dateRange.end]) {
      const source = fields.find((candidate) => candidate.key === key);
      if (
        !storedFields.has(key) ||
        source?.kind !== "date" ||
        !source.nullable ||
        !storage.find((column) => column.key === key)?.nullable ||
        claimedDates.has(key)
      )
        throw new EntityDeclarationError(
          `${context}.${field.key}: ${key} must be an unclaimed nullable stored date.`,
        );
      if (output.includes(key) || create.includes(key) || update.includes(key))
        throw new EntityDeclarationError(
          `${context}.${field.key}: endpoint ${key} is storage-only.`,
        );
      claimedDates.add(key);
    }
  }
  for (const field of fields) {
    const exposed =
      field.display.list || field.display.detail || field.control !== null;
    if (
      field.explanation?.resolver === "field" &&
      field.readKey === null &&
      !field.explanation.readPath &&
      !field.explanation.projections
    )
      throw new EntityDeclarationError(
        `${context}.${field.key} needs an explicit explanation readPath or projections.`,
      );
    if (
      exposed &&
      !storedFields.has(field.key) &&
      field.provenance === null &&
      field.dateRange === null
    )
      throw new EntityDeclarationError(
        `${context}.${field.key} is exposed without storage, a reference, or declared provenance.`,
      );
    if (
      field.provenance?.kind === "derived" &&
      (create.includes(field.key) || update.includes(field.key))
    )
      throw new EntityDeclarationError(
        `${context}.${field.key} is derived and cannot be directly createable or updateable.`,
      );
  }
};

const compileFieldModel = (
  value: EntityFieldModelMetadata | undefined,
  context: string,
  relations: EntityDeclarationMetadata["relations"],
  entityKey: string,
  titleField: string,
  indexes: NonNullable<EntityDeclarationMetadata["storage"]>["indexes"],
  readSchemas: RawReadSchemas,
): EntityFieldModel => {
  if (value === undefined) {
    return {
      fields: [],
      storage: [],
      create: [],
      update: [],
      bulk: [],
      audit: [],
      output: [],
      sort: null,
      derived: {},
      stored: {},
      rows: {},
      hierarchy: null,
      grouping: [],
      intents: null,
    };
  }
  const model = value;
  validateFanoutSelections(model, context);
  const fields = compileModelFields(
    model,
    relations,
    entityKey,
    titleField,
    readSchemas,
  );
  validateFieldSuggestions(fields, context);
  validateStoredSuggestionFields(fields, model.storage, entityKey, context);
  validateModelFieldDisplays(fields, context);
  const storage = compileModelStorage(model.storage, fields, context);
  const fieldKeys = fields.map(({ key }) => key);
  const storageKeys = storage.map(({ key }) => key);
  validateRecordSources(model.stored, fields, storageKeys, context);
  if (new Set(fieldKeys).size !== fieldKeys.length)
    throw new EntityDeclarationError(
      `${context}.fields contains duplicate keys.`,
    );
  if (new Set(storageKeys).size !== storageKeys.length)
    throw new EntityDeclarationError(
      `${context} declares duplicate columns. Identity and lifecycle columns are automatic.`,
    );
  const policy = (key: "create" | "update" | "audit" | "output") => {
    const values = model[key];
    if (new Set(values).size !== values.length)
      throw new EntityDeclarationError(
        `${context}.${key} contains duplicates.`,
      );
    for (const field of values) {
      if (!fieldKeys.includes(field))
        throw new EntityDeclarationError(
          `${context}.${key} references undeclared field ${field}.`,
        );
    }
    return values;
  };
  validateStoredFieldProjections(model, fields, context);
  const derived = compileDerived(model.derived, storageKeys, context);
  const hierarchy = compileHierarchy(
    model.hierarchy,
    fields,
    entityKey,
    context,
  );
  const sort = compileSort(model.sort, fieldKeys, derived, fields, context);
  const compiled = {
    fields,
    storage,
    create: policy("create"),
    update: policy("update"),
    bulk: deriveBulkUpdateFields(model, indexes),
    audit: policy("audit"),
    output: policy("output"),
    sort,
    derived,
    stored: model.stored,
    rows: model.rows,
    hierarchy,
    grouping: model.grouping ?? [],
    intents: compileEditIntents(model.intents, fieldKeys, `${context}.intents`),
    research: model.research,
  };
  validateResearchFillFields(
    model.research,
    fields,
    compiled.update,
    storageKeys,
    context,
  );
  validateFieldExposure(compiled, storageKeys, context);
  return compiled;
};

const derivableFilterKinds = new Set<string>([
  "text",
  "multiselect",
  "boolean",
  "presence",
  "range",
  "idMulti",
]);

type RawFilterDescriptor =
  EntityDeclarationMetadata["filters"]["descriptors"][number];

const validateDerivedFilter = (
  value: RawFilterDescriptor,
  kind: FilterDescriptor["kind"],
  modelField: EntityField | undefined,
  context: string,
): void => {
  const deriveSchema = value.deriveSchema ?? false;
  const schemaFromRead = value.schemaFromRead ?? false;
  const schemaRef = value.schemaRef ?? null;
  const schemaDescription = value.schemaDescription ?? null;
  if (
    !deriveSchema &&
    (schemaFromRead || schemaDescription !== null || schemaRef !== null)
  )
    throw new EntityDeclarationError(
      `${context} schemaFromRead/schemaDescription/schemaRef require deriveSchema.`,
    );
  if (schemaFromRead && schemaRef !== null)
    throw new EntityDeclarationError(
      `${context} cannot declare both schemaFromRead and schemaRef.`,
    );
  if (schemaFromRead && modelField?.validation.read == null)
    throw new EntityDeclarationError(
      `${context} schemaFromRead needs a model field ${value.columnId} with a read schema.`,
    );
  if (deriveSchema && !derivableFilterKinds.has(kind))
    throw new EntityDeclarationError(
      `${context} deriveSchema is unsupported for kind ${kind}.`,
    );
  if (value.range != null && kind !== "range")
    throw new EntityDeclarationError(
      `${context} range options apply only to range descriptors.`,
    );
};

/** The range kind a model field implies, or null when it implies none. */
const inferredRangeKind = (
  modelField: EntityField | undefined,
): "number" | "date" | null => {
  switch (modelField?.kind) {
    case "number":
      return "number";
    case "date":
    case "timestamp":
      return "date";
    default:
      return null;
  }
};

const resolveFilterRange = (
  value: RawFilterDescriptor,
  kind: FilterDescriptor["kind"],
  modelField: EntityField | undefined,
  context: string,
): FilterDescriptor["range"] => {
  if (kind !== "range") return null;
  // A hand-written request schema owns its own bounds; declaring `range`
  // beside it states them for clients, and the web contract test holds the
  // two in agreement.
  if (!(value.deriveSchema ?? false) && value.range == null) return null;
  const options = value.range ?? {};
  const rangeKind = options.kind ?? inferredRangeKind(modelField);
  if (rangeKind === null)
    throw new EntityDeclarationError(
      `${context} range needs range.kind or a numeric/date model field ${value.columnId}.`,
    );
  const int = options.int ?? false;
  if (rangeKind === "date" && int)
    throw new EntityDeclarationError(
      `${context} range.int apply only to numeric ranges.`,
    );
  return {
    kind: rangeKind,
    int,
    nonnegative: options.nonnegative ?? false,
    describe: options.describe ?? null,
  };
};

/** A stored id filter matches a foreign key by the referenced row's shortcode. */
const validateStoredReference = (
  value: RawFilterDescriptor,
  kind: FilterDescriptor["kind"],
  fields: readonly EntityStorageField[],
  context: string,
): void => {
  if (kind !== "idMulti") return;
  if (fields.some((field) => field.reference === null))
    throw new EntityDeclarationError(
      `${context} stored id filter needs a foreign-key field.`,
    );
  if (fields.some((field) => field.reference !== value.brandRef?.entity))
    throw new EntityDeclarationError(
      `${context} stored id filter's brandRef must name the entity its field references.`,
    );
};

/**
 * A stored filter is composed by the repository from the declaration alone,
 * so every shape it can take must be one the standard predicates handle: one
 * column (a text filter over columns declares `anyOf`), `array` only for a
 * multiselect over a `text-array` column (which in turn needs it), and a
 * boolean filter over a column that is not boolean reads as presence
 * (`true` is NOT NULL), which only means something on a nullable column.
 */
const validateStoredFilter = (
  value: RawFilterDescriptor,
  kind: FilterDescriptor["kind"],
  storage: readonly EntityStorageField[],
  context: string,
): FilterDescriptor["stored"] => {
  const raw = value.stored ?? false;
  if (raw === false) return null;
  if (kind === "text")
    throw new EntityDeclarationError(
      `${context} is a text filter, so it declares the fields it matches as anyOf, not stored.`,
    );
  if (!(value.deriveSchema ?? false))
    throw new EntityDeclarationError(
      `${context} stored requires deriveSchema.`,
    );
  const columns =
    raw === true ? [value.columnId] : (raw.columns ?? [value.columnId]);
  const array = raw === true ? false : (raw.array ?? false);
  const fields = columns.map((column) => {
    const field = storage.find(({ key }) => key === column);
    if (field === undefined)
      throw new EntityDeclarationError(
        `${context} stored needs a stored model field ${column}.`,
      );
    return field;
  });
  if (columns.length > 1)
    throw new EntityDeclarationError(
      `${context} stored names one field; a text filter over several declares anyOf.`,
    );
  const arrayColumn = fields.some((field) => field.kind === "text-array");
  if (array && !(kind === "multiselect" && arrayColumn))
    throw new EntityDeclarationError(
      `${context} stored.array applies only to a multiselect over a text-array field.`,
    );
  if (arrayColumn && !array)
    throw new EntityDeclarationError(
      `${context} stored over a text-array field needs stored.array.`,
    );
  validateStoredReference(value, kind, fields, context);
  if (
    kind === "boolean" &&
    fields.some((field) => field.kind !== "boolean" && !field.nullable)
  )
    throw new EntityDeclarationError(
      `${context} stored boolean over a non-boolean field reads as presence, so the field must be nullable.`,
    );
  return { columns, array };
};

/**
 * A text filter's `anyOf` members: each a stored text (or `text[]`) field,
 * else a `model.derived` key whose shape `compileListFields` checks.
 */
const validateAnyOf = (
  value: RawFilterDescriptor,
  kind: FilterDescriptor["kind"],
  storage: readonly EntityStorageField[],
  derivedKeys: readonly string[],
  context: string,
): FilterDescriptor["anyOf"] => {
  if (value.anyOf === undefined) return null;
  if (kind !== "text")
    throw new EntityDeclarationError(
      `${context} anyOf applies only to a text filter.`,
    );
  if (value.derived !== undefined)
    throw new EntityDeclarationError(
      `${context} matches either anyOf or one derived entry, not both.`,
    );
  if (!(value.deriveSchema ?? false))
    throw new EntityDeclarationError(`${context} anyOf requires deriveSchema.`);
  if (new Set(value.anyOf).size !== value.anyOf.length)
    throw new EntityDeclarationError(`${context} anyOf repeats a field.`);
  return value.anyOf.map((key) => {
    const field = storage.find((candidate) => candidate.key === key);
    if (field !== undefined) {
      if (field.kind !== "text" && field.kind !== "text-array")
        throw new EntityDeclarationError(
          `${context} anyOf ${key} is a ${field.kind} field; a text filter matches text or text-array fields.`,
        );
      return { key, source: "field" as const };
    }
    if (derivedKeys.includes(key)) return { key, source: "derived" as const };
    throw new EntityDeclarationError(
      `${context} anyOf ${key} names no stored model field or model.derived entry.`,
    );
  });
};

/**
 * The list-route query parameter a filter binds to: the filter field (or the
 * column id) for a scalar, the `From/To` (date) or `Min/Max` (number) pair
 * for a range. A declaration overrides it only where the hand-written filter
 * schema diverges; the http-api stage checks every binding against the list
 * route's parameters.
 */
const filterWire = (
  value: RawFilterDescriptor,
  kind: FilterDescriptor["kind"],
  range: FilterDescriptor["range"],
  modelField: EntityField | undefined,
): FilterDescriptor["wire"] => {
  if (value.wire != null) return value.wire;
  const name = value.field ?? value.columnId;
  if (kind !== "range") return { kind: "param", name };
  const rangeKind = range?.kind ?? inferredRangeKind(modelField) ?? "date";
  return rangeKind === "date"
    ? { kind: "range", from: `${name}From`, to: `${name}To` }
    : { kind: "range", from: `${name}Min`, to: `${name}Max` };
};

/**
 * A range descriptor's presets either all carry the fields they set
 * (`expand`, which the generator turns into the expander) or are resolved by a
 * hand-written `expandRef` — never a mix, or an option would silently resolve
 * to nothing.
 */
const validateFilterPresets = (
  value: RawFilterDescriptor,
  kind: FilterDescriptor["kind"],
  options: FilterDescriptor["options"],
  context: string,
): void => {
  const expanding = (options ?? []).filter(
    (option) => option.expand !== undefined,
  );
  if (expanding.length === 0) return;
  if (kind !== "range" || value.expandRef != null)
    throw new EntityDeclarationError(
      `${context} option expand needs a range descriptor without an expandRef.`,
    );
  if (expanding.length !== options?.length)
    throw new EntityDeclarationError(
      `${context} every option must declare expand once one does.`,
    );
};

const validateFilterReference = (
  value: RawFilterDescriptor,
  kind: FilterDescriptor["kind"],
  context: string,
): void => {
  const isIdentifier = kind === "idMulti";
  // Every id filter is a Filters-menu picker, so its URL values stay
  // shortcode-native and a detail page can find it as a back-filter.
  if (isIdentifier && value.brandRef == null) {
    throw new EntityDeclarationError(
      `${context} ${kind} filters require brandRef so browser URL values stay shortcode-native.`,
    );
  }
  if (value.brandRef != null && !isIdentifier) {
    throw new EntityDeclarationError(
      `${context} brandRef is only valid for idMulti filters.`,
    );
  }
  if (
    value.currentMember === true &&
    !(isIdentifier && value.brandRef?.entity === "ledgerParty")
  )
    throw new EntityDeclarationError(
      `${context} currentMember (@me) applies only to an idMulti filter over ledgerParty.`,
    );
  if (value.singleValue !== undefined && !isIdentifier)
    throw new EntityDeclarationError(
      `${context} singleValue applies only to an idMulti scope filter.`,
    );
};

/**
 * A multiselect filter over an enum field takes the field's options, so a value
 * added to the enum reaches the filter menu and its URL schema. A declared
 * copy (kept for per-option colors) must name exactly the field's values:
 * a copy that fell behind the enum once hid every AI Run from `/runs`.
 */
const enumFilterOptions = (
  value: RawFilterDescriptor,
  kind: FilterDescriptor["kind"],
  modelField: EntityField | undefined,
  context: string,
): FilterDescriptor["options"] => {
  const declared = value.options ?? null;
  const fieldOptions = modelField?.control?.options ?? null;
  // A descriptor bound to its own param (`field`) has its own vocabulary,
  // such as inventory placement's `all`.
  const filtersField = value.field == null || value.field === value.columnId;
  if (kind !== "multiselect" || modelField?.kind !== "enum" || !filtersField)
    return declared;
  if (fieldOptions === null) {
    if (
      declared === null &&
      value.optionsRef == null &&
      value.optionsKey == null &&
      value.schemaRef == null &&
      modelField.display.valueOptions
    )
      return modelField.display.valueOptions.map(({ value: opt, label }) => ({
        value: opt,
        label,
      }));
    return declared;
  }
  if (declared === null)
    return value.optionsRef != null ||
      value.optionsKey != null ||
      value.schemaRef != null
      ? null
      : fieldOptions.map((option) => ({ ...option }));
  const declaredValues = declared
    .filter((option) => option.meta !== true)
    .map((option) => option.value)
    .sort();
  const fieldValues = fieldOptions.map((option) => option.value).sort();
  if (declaredValues.join("\0") !== fieldValues.join("\0"))
    throw new EntityDeclarationError(
      `${context} options must match ${value.columnId}'s control options (${fieldValues.join(", ")}); omit them to derive from the field.`,
    );
  return declared.map((option) => {
    const resolved = fieldOptions.find(
      (candidate) => candidate.value === option.value,
    );
    return resolved
      ? {
          ...option,
          color: resolved.color,
          role: resolved.role,
          glyph: resolved.glyph,
        }
      : option;
  });
};

/**
 * The generated Any value / No value key of a compiled value filter: every
 * multiselect or idMulti filter over a nullable (or `text[]`) stored field
 * that a person can pick from. A hand-written filter declares its own.
 */
const storedPresence = (
  value: RawFilterDescriptor,
  kind: FilterDescriptor["kind"],
  stored: FilterDescriptor["stored"],
  storage: readonly EntityStorageField[],
  label: string,
  context: string,
): FilterDescriptor["nullable"] => {
  if (stored === null) return value.nullable ?? null;
  if (value.nullable != null)
    throw new EntityDeclarationError(
      `${context} is compiled, so its Any value / No value key is generated; remove nullable.`,
    );
  const field = storage.find(({ key }) => key === stored.columns[0]);
  if (
    kind !== "multiselect" &&
    kind !== "idMulti" &&
    !(kind === "boolean" && field?.kind === "boolean")
  )
    return null;
  return field?.nullable || field?.kind === "text-array"
    ? { field: `${value.columnId}PresenceFilter`, label: label.toLowerCase() }
    : null;
};

/**
 * A value filter that derives its schema binds to the stored field its
 * `columnId` names (`stored` requires `deriveSchema`). Text filters declare
 * `anyOf` and range filters resolve their own source. An unbound filter named
 * after a `model.derived` entry binds to it in `compileListFields`, which also
 * sees synthesized entries.
 */
const inferStoredBinding = (
  value: RawFilterDescriptor,
  storage: readonly EntityStorageField[],
): RawFilterDescriptor => {
  if (
    value.stored !== undefined ||
    value.derived !== undefined ||
    value.anyOf !== undefined ||
    value.kind === "text" ||
    value.kind === "range"
  )
    return value;
  return (value.deriveSchema ?? false) &&
    storage.some(({ key }) => key === value.columnId)
    ? { ...value, stored: true }
    : value;
};

const filterDescriptor = (
  declared: RawFilterDescriptor,
  fields: readonly EntityField[],
  storage: readonly EntityStorageField[],
  derivedKeys: readonly string[],
  context: string,
): FilterDescriptor => {
  const modelField = fields.find((field) => field.key === declared.columnId);
  const resolvedPlaceholder =
    declared.placeholder ??
    `Filter by ${(
      declared.label ??
      modelField?.label ??
      inferredFieldLabel(declared.columnId, Boolean(modelField?.reference))
    ).toLowerCase()}...`;
  const value = inferStoredBinding(
    { ...declared, placeholder: resolvedPlaceholder },
    storage,
  );
  const parsedKind = FILTER_KINDS.find((candidate) => candidate === value.kind);
  if (parsedKind === undefined) {
    throw new EntityDeclarationError(
      `${context}.kind ${String(value.kind)} is unsupported; value filters are any-of (multiselect, idMulti) or boolean.`,
    );
  }
  const optionsRef = value.optionsRef ?? null;
  if (value.options != null && optionsRef !== null) {
    throw new EntityDeclarationError(
      `${context} cannot declare both options and optionsRef.`,
    );
  }
  const options = enumFilterOptions(value, parsedKind, modelField, context);
  validateFilterPresets(value, parsedKind, options, context);
  validateFilterReference(value, parsedKind, context);
  validateDerivedFilter(value, parsedKind, modelField, context);
  const stored = validateStoredFilter(value, parsedKind, storage, context);
  if (stored !== null && value.derived !== undefined)
    throw new EntityDeclarationError(
      `${context} is either stored or derived, not both.`,
    );
  const anyOf = validateAnyOf(value, parsedKind, storage, derivedKeys, context);
  const range = resolveFilterRange(value, parsedKind, modelField, context);
  return {
    columnId: value.columnId,
    field: value.field ?? null,
    urlKey: value.urlKey ?? value.columnId,
    kind: parsedKind,
    placeholder: resolvedPlaceholder,
    options,
    optionsRef,
    optionsKey: value.optionsKey ?? null,
    ...(value.optionSource ? { optionSource: value.optionSource } : {}),
    label: value.label ?? null,
    ...(value.icon ? { icon: value.icon } : {}),
    schemaDescription: value.schemaDescription ?? null,
    deriveSchema: value.deriveSchema ?? false,
    schemaFromRead: value.schemaFromRead ?? false,
    brandRef: value.brandRef ?? null,
    expandRef: value.expandRef ?? null,
    schemaRef: value.schemaRef ?? null,
    stored,
    anyOf,
    derived:
      value.derived === undefined
        ? null
        : value.derived === true
          ? value.columnId
          : value.derived,
    range,
    nullable: storedPresence(
      value,
      parsedKind,
      stored,
      storage,
      value.label ?? modelField?.label ?? humanize(value.columnId),
      context,
    ),
    // A multiselect over a `text[]` column holds several values per row, so
    // it can match all of the picked ones.
    match: stored?.array ? { field: `${value.columnId}Match` } : null,
    exclude: null,
    subtree: value.subtreeParam ?? null,
    currentMember: value.currentMember === true,
    singleValue: value.singleValue?.reason ?? null,
    exclusiveGroup: value.singleValue?.group ?? null,
    aliasOf: null,
    sentinels: value.sentinels ?? null,
    wire: filterWire(value, parsedKind, range, modelField),
    // Server-only: `compileListFields` moves it into `listFields.terms`.
    ...(value.terms === undefined ? {} : { terms: value.terms }),
  };
};

const validateDeclarationCapabilities = (
  declaration: EntityDeclarationMetadata,
  context: string,
): void => {
  const capabilities = declaration.capabilities;
  const { delete: deleteOwner, merge: mergeOwner } =
    capabilities.operationOwners;
  const deleteCapability = capabilities.delete;
  if (deleteCapability !== null) {
    if (deleteOwner === null) {
      throw new EntityDeclarationError(
        `${context}.capabilities.operationOwners.delete is required for delete.`,
      );
    }
  }
  if (deleteCapability === null && deleteOwner !== null) {
    throw new EntityDeclarationError(
      `${context}.capabilities.operationOwners.delete must be null without delete.`,
    );
  }
  const mergeCapability = capabilities.merge;
  if (mergeCapability !== (mergeOwner !== null)) {
    throw new EntityDeclarationError(
      `${context}.capabilities.operationOwners.merge must match merge capability.`,
    );
  }
  if (capabilities.mergeFlow === "specialized" && !mergeCapability)
    throw new EntityDeclarationError(
      `${context}.capabilities.mergeFlow is specialized without a merge capability.`,
    );
  if (capabilities.mergeUndo && !mergeCapability)
    throw new EntityDeclarationError(
      `${context}.capabilities.mergeUndo requires a merge capability.`,
    );
  for (const [index, name] of (capabilities.mcp ?? []).entries()) {
    if (!SUPPORTED_MCP_ACTIONS.has(name))
      throw new EntityDeclarationError(
        `${context}.capabilities.mcp[${index}] is unsupported.`,
      );
  }
  for (const name of Object.keys(capabilities.mcpExclude)) {
    if (!SUPPORTED_MCP_ACTIONS.has(name))
      throw new EntityDeclarationError(
        `${context}.capabilities.mcpExclude.${name} is not an MCP action.`,
      );
  }
};

const SUPPORTED_MCP_ACTIONS = new Set([
  "get",
  "list",
  "search",
  "create",
  "update",
  "delete",
  "bulkUpdate",
  "merge",
]);

/**
 * MCP exposes what the kernel serves — the same reads and writes
 * `kernelActionsFor` binds — less any declared exclusion. Only an entity with
 * no kernel repository (USDA, served by its own workflow) lists its tools.
 */
const compileMcpActions = (
  declaration: EntityDeclarationMetadata,
  context: string,
): readonly string[] => {
  const capabilities = declaration.capabilities;
  const kernel =
    declaration.extensions.ports.repository !== null ||
    (declaration.table !== null &&
      declaration.fields !== null &&
      declaration.identifiers.shortcode !== null);
  if (!kernel) {
    if (capabilities.mcp === undefined)
      throw new EntityDeclarationError(
        `${context}.capabilities.mcp is required without a kernel repository.`,
      );
    return capabilities.mcp;
  }
  if (capabilities.mcp !== undefined)
    throw new EntityDeclarationError(
      `${context}.capabilities.mcp is derived from the kernel; declare mcpExclude instead.`,
    );
  const reads = [
    "get",
    "list",
    ...(declaration.search.enabled ? ["search"] : []),
  ];
  const writes =
    capabilities.lifecycle === "readOnly"
      ? []
      : [
          ...(declaration.fields?.create ? ["create"] : []),
          ...(declaration.fields?.update ? ["update"] : []),
          ...(declaration.fields?.update &&
          declaration.model &&
          deriveBulkUpdateFields(
            declaration.model,
            declaration.storage?.indexes,
          ).length > 0
            ? ["bulkUpdate"]
            : []),
          ...(capabilities.delete === null ? [] : ["delete"]),
          ...(capabilities.merge ? ["merge"] : []),
        ];
  return [...reads, ...writes].filter(
    (action) => !(action in capabilities.mcpExclude),
  );
};

// Provenance shapes are strict source contracts; graph semantics are checked against the complete catalog.
const normalizedDeclarationRelations = (
  relations: EntityDeclarationMetadata["relations"],
  context: string,
): void => {
  const relationKeys = new Set<string>();
  for (const [index, relation] of relations.entries()) {
    const relationContext = `${context}.relations[${index}]`;
    if (relationKeys.has(relation.key))
      throw new EntityDeclarationError(
        `${context}.relations contains duplicate keys.`,
      );
    relationKeys.add(relation.key);
    const sourceKey = relation.sourceKey ?? relation.key;
    const provenance = relation.provenance;
    if (provenance.kind === "local-path" && relation.inverse === undefined)
      throw new EntityDeclarationError(
        `${relationContext} local-path requires inverse.`,
      );
    const sources = relation.sources ?? [];
    const sourceKeys = [sourceKey];
    for (const [sourceIndex, source] of sources.entries()) {
      sourceKeys.push(source.key);
      const sourceProvenance = source.provenance;
      if (
        sourceProvenance.kind === "local-path" &&
        source.inverse === undefined
      ) {
        throw new EntityDeclarationError(
          `${relationContext}.sources[${sourceIndex}] local-path requires inverse.`,
        );
      }
    }
    if (new Set(sourceKeys).size !== sourceKeys.length) {
      throw new EntityDeclarationError(
        `${relationContext} contains duplicate source keys.`,
      );
    }
    if (relation.mutation !== undefined) {
      if (!sourceKeys.includes(relation.mutation.source)) {
        throw new EntityDeclarationError(
          `${relationContext}.mutation.source must name a declared source.`,
        );
      }
      if (
        new Set(relation.mutation.audiences).size !==
        relation.mutation.audiences.length
      ) {
        throw new EntityDeclarationError(
          `${relationContext}.mutation.audiences contains duplicates.`,
        );
      }
    }
  }
};

const serializedDeclarationRelations = (
  relations: EntityDeclarationMetadata["relations"],
): DeclarationObject[] =>
  relations.map((relation) => {
    const serialized: DeclarationObject = {
      key: relation.key,
      label: relation.label,
      target: relation.target,
      cardinality: relation.cardinality,
      sourceKey: relation.sourceKey ?? relation.key,
      provenance: relation.provenance,
      sources: (relation.sources ?? []).map((source) => ({
        key: source.key,
        label: source.label,
        provenance: source.provenance,
        ...(source.inverse === undefined ? {} : { inverse: source.inverse }),
      })),
    };
    if (relation.inverse !== undefined) serialized.inverse = relation.inverse;
    if (relation.derived === true) serialized.derived = true;
    if (relation.inverseOmit !== undefined)
      serialized.inverseOmit = relation.inverseOmit;
    if (relation.mutation !== undefined) {
      serialized.mutation = {
        source: relation.mutation.source,
        itemSchema: { ...relation.mutation.itemSchema },
        rowSchema: { ...relation.mutation.rowSchema },
        adapter: { ...relation.mutation.adapter },
        audiences: [...relation.mutation.audiences],
      };
    }
    return serialized;
  });

const declarationDescriptor = (
  declaration: EntityDeclarationMetadata,
  context: string,
  mcpActions: ReturnType<typeof compileMcpActions>,
): DeclarationObject => {
  const descriptor: DeclarationObject = {
    dbTable: declaration.table,
    idBrand: declaration.identifiers.brand,
  };
  if (declaration.identifiers.shortcode !== null) {
    descriptor.shortcodePrefix = declaration.identifiers.shortcode;
  }
  descriptor.softDelete = declaration.capabilities.softDelete;
  if (declaration.route === null) descriptor.browserRoutes = false;
  descriptor.auditable = declaration.capabilities.auditable;
  descriptor.backgroundResultAlert =
    declaration.capabilities.backgroundResultAlert;
  descriptor.hasImages =
    declaration.capabilities.images.storage === "gallery" ||
    declaration.capabilities.images.storage === "cover";
  descriptor.imageStorage = declaration.capabilities.images.storage;
  descriptor.images = declaration.capabilities.images;
  descriptor.displayImages = true;
  descriptor.searchable = declaration.search.enabled;
  descriptor.embeddable = declaration.search.embedding;
  const signals = declaration.extensions.relatednessSignals;
  if (
    signals.length &&
    signals.filter((signal) => signal.kind === "semantic").length !== 1
  )
    throw new Error(
      `${context}: relatedness requires exactly one semantic signal`,
    );
  if (signals.length && !declaration.search.embedding)
    throw new Error(`${context}: relatedness requires semantic search`);
  for (const signal of signals) {
    if (signal.kind !== "scalarOverlap") continue;
    const field = declaration.model?.fields.find(
      (field) => field.key === signal.field,
    );
    if (
      !field ||
      field.kind !== "text-array" ||
      !declaration.model?.storage.some(
        (field) =>
          field.key === signal.field && field.specialized === "text-array",
      )
    )
      throw new Error(
        `${context}: relatedness overlap ${signal.field} must be stored text arrays`,
      );
  }
  descriptor.relatednessSignals = signals;
  descriptor.countable = declaration.capabilities.countable;
  descriptor.relationships = serializedDeclarationRelations(
    declaration.relations,
  );
  descriptor.lifecycle = {
    delete: declaration.capabilities.delete,
    merge: declaration.capabilities.merge,
  };
  descriptor.mcp = [...mcpActions];

  return descriptor;
};

const compiledShortcode = (
  descriptor: DeclarationObject,
  context: string,
): string | null => {
  const value = descriptor.shortcodePrefix;
  if (value === undefined) return null;
  const shortcode = stringValue(value, `${context}.descriptor.shortcodePrefix`);
  if (!/^[A-Z]{2,5}-$/.test(shortcode))
    throw new EntityDeclarationError(
      `${context}.descriptor.shortcodePrefix must be a 2-5 letter uppercase prefix ending in a hyphen.`,
    );
  return shortcode;
};

// `titleField` names a READ PROJECTION key, not a model field key — the two
// diverge whenever a field renames itself for output (cookbook's `name`
// field reads out as `book`, so `titleField: "book"` is correct and must
// stay valid). A field with `readKey: null` is excluded from the read
// projection entirely and can never be a legal titleField. Skipped when the
// declaration has no read-projected fields at all (no `model`, or every
// field is storage-only) — there is then no read projection to validate
// against, which minimal test-only declarations elsewhere rely on.
const validateTitleField = (
  titleField: string,
  fieldModel: CompiledEntity["fieldModel"],
  key: string,
  context: string,
) => {
  if (!fieldModel.fields.some(({ readKey }) => readKey !== null)) return;
  const titleModel = fieldModel.fields.find(
    ({ readKey }) => readKey === titleField,
  );
  if (titleModel === undefined)
    throw new EntityDeclarationError(
      `${context}.presentation.titleField "${titleField}" for entity "${key}" must be a read-projection key (a field's readKey, or its key when readKey is unset) of a declared, readable field.`,
    );
  // A title that can read out empty leaves every generic surface (page
  // title, list row, relations graph, native row) showing a bare shortcode.
  // Entities whose natural title is optional declare a storage-less
  // `displayName` (read-only, computed in the repo mapper) and point here.
  const readsNull = titleModel.validation.read?.safeParse(null).success;
  if (titleModel.kind !== "text" || titleModel.nullable || readsNull)
    throw new EntityDeclarationError(
      `${context}.presentation.titleField "${titleField}" for entity "${key}" must be a non-nullable text field; declare a read-only computed \`displayName\` when the natural title can be empty.`,
    );
};

/**
 * Entities whose detail route stays hand-written (`route.detail: null`).
 * Every other entity's page is the generic detail. `recipe` still renders
 * `GenericEntityDetail`; its route is hand-written only for the workflow
 * slot's URL search keys. `usda-food` is the external USDA catalog, keyed by
 * FDC id rather than a Cubby shortcode.
 */
const HAND_WRITTEN_DETAIL_ROUTES = new Set(["recipe", "usda-food"]);

/**
 * `lifecycle: "readOnly"` declares no write capability, and a declared
 * `resolve` matches names over the entity's own stored text columns; it may
 * create only where a create contract exists.
 */
const validateLifecycleAndResolve = (
  declaration: EntityDeclarationMetadata,
  fieldModel: EntityFieldModel,
  hasShortcode: boolean,
  context: string,
) => {
  const { capabilities, fields } = declaration;
  const readOnly = capabilities.lifecycle === "readOnly";
  if (
    readOnly &&
    (fields?.create != null ||
      fields?.update != null ||
      capabilities.merge ||
      capabilities.operationOwners.delete === "kernel")
  )
    throw new EntityDeclarationError(
      `${context}.capabilities.lifecycle is readOnly but the entity declares a create, update, merge or kernel delete capability.`,
    );
  const { resolve } = capabilities;
  if (resolve === null) return;
  if (!hasShortcode)
    throw new EntityDeclarationError(
      `${context}.capabilities.resolve needs a shortcode entity.`,
    );
  if (resolve.createMissing && (fields?.create == null || readOnly))
    throw new EntityDeclarationError(
      `${context}.capabilities.resolve.createMissing needs a create contract.`,
    );
  const stored = new Map(
    fieldModel.storage.map((entry) => [entry.key, entry.kind] as const),
  );
  for (const column of [...resolve.match, ...resolve.scope])
    if (!stored.has(column))
      throw new EntityDeclarationError(
        `${context}.capabilities.resolve names ${column}, which is not a stored field.`,
      );
  for (const column of resolve.match) {
    const kind = stored.get(column);
    if (kind !== "text" && kind !== "text-array")
      throw new EntityDeclarationError(
        `${context}.capabilities.resolve.match ${column} is ${String(kind)}; only text and text-array columns match names.`,
      );
  }
};

/**
 * A route defaults to generated list and detail pages over the generic
 * renderers. The detail page reads the kernel `get`, so every kernel entity
 * gets it, writable or not; only the allowlisted hand-written routes opt out.
 */
const validateRouteRosters = (
  key: string,
  route: EntityDeclarationMetadata["route"],
  contract: CompiledEntity["contract"],
  kernel: boolean,
  timeline: CompiledEntity["timeline"],
  context: string,
) => {
  if (timeline !== null && contract === null)
    throw new EntityDeclarationError(
      `${context}.capabilities.timeline needs a contract (the timeline is an HTTP resource verb).`,
    );
  if (route === null) return;
  if (route.list === true && contract === null)
    throw new EntityDeclarationError(
      `${context}.route.list is true but the entity has no contract (nothing to list); declare route.list: null.`,
    );
  if (route.detail === null && !HAND_WRITTEN_DETAIL_ROUTES.has(key))
    throw new EntityDeclarationError(
      `${context}.route.detail is null; every entity gets the generic detail page. Omit route.detail and put specialized UI in a detail slot.`,
    );
  if (route.detail === true && !kernel)
    throw new EntityDeclarationError(
      `${context}.route.detail is true but the kernel serves no get for this entity; declare route.detail: null.`,
    );
};

/**
 * A dialog-created entity needs a capture intent for the generated index's
 * `CreateDialogAction` (and the `?create=true` search key) to open anything.
 */
const validateRouteCreate = (
  route: EntityDeclarationMetadata["route"],
  fieldModel: EntityFieldModel,
  context: string,
) => {
  if (
    route?.create === "dialog" &&
    !(fieldModel.intents?.create ?? []).includes("capture")
  ) {
    throw new EntityDeclarationError(
      `${context}.route.create is "dialog" but model.intents.create lacks "capture".`,
    );
  }
};

type SavedView = CompiledEntity["inspector"]["list"]["savedViews"][number];

const TRIAGE_STRIP_SYSTEM_FILTER_IDS = new Set([
  "dataStatus",
  "dataGaps",
  "dataScoreBand",
  "dataScore",
  "hasDataExceptions",
  "dataQuality",
  "phase",
  "machineryStage",
  "foodsOnly",
  "dateKind",
]);

const isDiscreteTriageDescriptor = (descriptor: FilterDescriptor): boolean =>
  descriptor.aliasOf === null &&
  !descriptor.columnId.startsWith("related:") &&
  !descriptor.columnId.startsWith("inheritance:") &&
  !descriptor.columnId.endsWith("Mode") &&
  !TRIAGE_STRIP_SYSTEM_FILTER_IDS.has(descriptor.columnId) &&
  (descriptor.kind === "idMulti" ||
    descriptor.kind === "multiselect" ||
    descriptor.kind === "boolean");

const MEMBER_TRIAGE_PREFERENCE = [
  "likelyPurchaserId",
  "purchaserId",
  "ownerLedgerPartyId",
  "ledgerPartyId",
  "assigneeId",
  "capturedByPartyId",
];

const PREFERRED_ENUM_TRIAGE_FIELDS = [
  "verdict",
  "status",
  "state",
  "matchState",
  "role",
  "classification",
  "type",
  "kind",
  "feature",
  "sourceType",
  "source",
  "placement",
];

const optionCountFor = (
  descriptor: FilterDescriptor,
  fieldModel: EntityFieldModel,
): number | null => {
  if (descriptor.options !== null) return descriptor.options.length;
  const field = fieldModel.fields.find((f) => f.key === descriptor.columnId);
  if (field?.control?.options) return field.control.options.length;
  if (field?.display.valueOptions) return field.display.valueOptions.length;
  if (descriptor.kind === "boolean") return 2;
  return null;
};

const isBoundedEnumDescriptor = (
  descriptor: FilterDescriptor,
  fieldModel: EntityFieldModel,
  maxOptions = 10,
): boolean => {
  if (descriptor.kind !== "multiselect") return false;
  const count = optionCountFor(descriptor, fieldModel);
  return count !== null && count >= 2 && count <= maxOptions;
};

const validateDeclaredTriageStrip = (
  declared: { field: string; secondaryField?: string },
  byColumn: ReadonlyMap<string, FilterDescriptor>,
  context: string,
): { field: string; secondaryField: string | null } => {
  const primary = byColumn.get(declared.field);
  if (!primary || !isDiscreteTriageDescriptor(primary)) {
    throw new EntityDeclarationError(
      `${context}.triageStrip.field "${declared.field}" must name a discrete filter descriptor.`,
    );
  }
  if (declared.secondaryField !== undefined) {
    const secondary = byColumn.get(declared.secondaryField);
    if (!secondary || !isDiscreteTriageDescriptor(secondary)) {
      throw new EntityDeclarationError(
        `${context}.triageStrip.secondaryField "${declared.secondaryField}" must name a discrete filter descriptor.`,
      );
    }
    if (declared.secondaryField === declared.field) {
      throw new EntityDeclarationError(
        `${context}.triageStrip.secondaryField must differ from field.`,
      );
    }
  }
  return {
    field: declared.field,
    secondaryField: declared.secondaryField ?? null,
  };
};

const findPreferredMemberTriage = (
  eligible: readonly FilterDescriptor[],
): FilterDescriptor | null => {
  for (const preferred of MEMBER_TRIAGE_PREFERENCE) {
    const match = eligible.find(
      (d) =>
        d.columnId === preferred &&
        d.kind === "idMulti" &&
        d.brandRef?.entity === "ledgerParty",
    );
    if (match) return match;
  }
  return null;
};

const findPreferredEnumTriage = (
  eligible: readonly FilterDescriptor[],
  fieldModel: EntityFieldModel,
): FilterDescriptor | null => {
  for (const preferred of PREFERRED_ENUM_TRIAGE_FIELDS) {
    const match = eligible.find(
      (d) =>
        d.columnId === preferred && isBoundedEnumDescriptor(d, fieldModel, 14),
    );
    if (match) return match;
  }
  return eligible.find((d) => isBoundedEnumDescriptor(d, fieldModel)) ?? null;
};

const resolveTriageStrip = (
  declared: { field: string; secondaryField?: string } | null | undefined,
  stateField: string | null,
  descriptors: readonly FilterDescriptor[],
  fieldModel: EntityFieldModel,
  context: string,
): { field: string; secondaryField: string | null } | null => {
  if (declared === null) return null;
  if (declared !== undefined) {
    const byColumn = new Map(descriptors.map((d) => [d.columnId, d]));
    return validateDeclaredTriageStrip(declared, byColumn, context);
  }

  const eligible = descriptors.filter(isDiscreteTriageDescriptor);
  const memberMatch = findPreferredMemberTriage(eligible);
  const stateMatch =
    stateField !== null
      ? (eligible.find(
          (d) =>
            d.columnId === stateField && isBoundedEnumDescriptor(d, fieldModel),
        ) ?? null)
      : null;

  if (stateMatch && stateMatch.columnId !== "reconciliation") {
    return {
      field: stateMatch.columnId,
      secondaryField:
        memberMatch && memberMatch.columnId !== stateMatch.columnId
          ? memberMatch.columnId
          : null,
    };
  }
  if (memberMatch) return { field: memberMatch.columnId, secondaryField: null };

  const enumMatch = findPreferredEnumTriage(eligible, fieldModel);
  return enumMatch ? { field: enumMatch.columnId, secondaryField: null } : null;
};

/**
 * Pinned column filters (a saved view's, the opening `initialFilter`): each
 * names one of the entity's descriptors with a value its control can hold.
 */
const validatePinnedFilters = (
  filters: SavedView["filters"],
  byColumn: ReadonlyMap<string, FilterDescriptor>,
  where: string,
): void => {
  const filterIds = new Set<string>();
  for (const filter of filters) {
    const descriptor = byColumn.get(filter.id);
    if (descriptor === undefined)
      throw new EntityDeclarationError(
        `${where} pins unknown filter ${filter.id}.`,
      );
    if (filterIds.has(filter.id))
      throw new EntityDeclarationError(
        `${where} pins filter ${filter.id} twice.`,
      );
    filterIds.add(filter.id);
    const values = Array.isArray(filter.value) ? filter.value : [filter.value];
    const optionValues = new Set(
      (descriptor.options ?? []).map((option) => option.value),
    );
    for (const value of values) {
      if (descriptor.kind === "presence" && !["has", "none"].includes(value))
        throw new EntityDeclarationError(
          `${where} pins ${filter.id}=${value}; a presence filter holds "has" or "none".`,
        );
      if (
        descriptor.kind === "boolean" &&
        !["true", "false"].includes(value) &&
        !(descriptor.nullable !== null && SENTINELS.has(value))
      )
        throw new EntityDeclarationError(
          `${where} pins ${filter.id}=${value}; a boolean filter holds "true" or "false".`,
        );
      if (
        descriptor.kind === "range" &&
        descriptor.expandRef === null &&
        descriptor.options !== null &&
        !(
          dateRangeBounds(descriptor) !== null &&
          parseRangeBounds(value) !== undefined
        ) &&
        !(
          descriptor.wire.kind === "range" &&
          descriptor.wire.presence !== undefined &&
          ["has", "none"].includes(value)
        ) &&
        descriptor.options.find((option) => option.value === value)?.expand ===
          undefined
      )
        throw new EntityDeclarationError(
          `${where} pins range ${filter.id}=${value}, a preset that expands to nothing.`,
        );
      if (
        descriptor.kind === "multiselect" &&
        descriptor.options !== null &&
        !optionValues.has(value) &&
        !(descriptor.nullable !== null && SENTINELS.has(value)) &&
        !(descriptor.match !== null && value === FILTER_ALL)
      )
        throw new EntityDeclarationError(
          `${where} pins ${filter.id}=${value}, which is not one of its options.`,
        );
    }
  }
};

/**
 * A saved view is applied by writing real filter state, so each pinned filter
 * must be a descriptor of this entity with a value the control can hold. A
 * typo'd id or a range preset that expands to nothing would leave the view
 * lit while selecting every row; the
 * layout and sort may only name columns the list actually has.
 */
const validateSavedViews = (
  views: readonly SavedView[],
  fieldModel: EntityFieldModel,
  descriptors: readonly FilterDescriptor[],
  listViews: CompiledEntity["inspector"]["list"]["views"],
  context: string,
): void => {
  const listViewIds = new Set(
    listViews.map((view) => (typeof view === "string" ? view : view.id)),
  );
  const byColumn = new Map(
    descriptors.map((descriptor) => [descriptor.columnId, descriptor]),
  );
  const listColumns = new Set(
    fieldModel.fields
      .filter((field) => field.display.list)
      .map((field) => field.display.columnId ?? field.key),
  );
  const sortable = new Set([
    ...(fieldModel.sort?.fields ?? []),
    ...listColumns,
  ]);
  const ids = new Set<string>();
  for (const view of views) {
    const where = `${context}[${view.id}]`;
    if (ids.has(view.id))
      throw new EntityDeclarationError(`${context} repeats the id ${view.id}.`);
    ids.add(view.id);
    // The built-in Pivot is checked once grouping compiles (below).
    if (
      view.view !== null &&
      view.view !== "pivot" &&
      !listViewIds.has(view.view)
    )
      throw new EntityDeclarationError(
        `${where} opens in ${view.view}, which this list does not offer.`,
      );
    validatePinnedFilters(view.filters, byColumn, where);
    for (const column of Object.keys(view.layout?.columnVisibility ?? {})) {
      // A relation column outside the field model still hosts its header
      // filter, so its descriptor id is as good as a declared field's.
      if (!listColumns.has(column) && !byColumn.has(column))
        throw new EntityDeclarationError(
          `${where}.layout names ${column}, which is neither a declared list column nor a filter-hosting column.`,
        );
    }
    for (const sort of view.sort ?? []) {
      if (!sortable.has(sort.id))
        throw new EntityDeclarationError(
          `${where}.sort names ${sort.id}, which is not a sortable column.`,
        );
    }
  }
};

/** Names plus the declaration's `presentation` block with its defaults resolved. */
const compiledInspector = (
  declaration: EntityDeclarationMetadata,
  fieldModel: EntityFieldModel,
  ports: EntityPorts,
  context: string,
  readSchemas: RawReadSchemas,
  filterDescriptors: readonly FilterDescriptor[],
): CompiledEntity["inspector"] => {
  const presentation = compilePresentation(
    declaration.presentation,
    {
      entityKey: declaration.key,
      fieldModel,
      relations: declaration.relations,
      capabilities: declaration.capabilities,
      ports,
      hasUpdate: declaration.fields?.update != null,
      readSchemas,
    },
    `${context}.presentation`,
  );
  presentation.list.triageStrip = resolveTriageStrip(
    declaration.presentation.list.triageStrip,
    declaration.presentation.state?.field ?? null,
    filterDescriptors,
    fieldModel,
    `${context}.presentation.list`,
  );
  return {
    singular: declaration.names.singular,
    plural: declaration.names.plural,
    ...presentation,
  };
};

// The override-comparison audit recompiles the whole catalog once per
// override with one declaration changed; the others are the same objects, so
// their (slow, recursive) metadata parse is reused.
const parsedDeclarations = new WeakMap<
  DeclarationObject,
  ReturnType<typeof parseEntityDeclarationMetadata>
>();
const parseDeclaration = (declared: DeclarationObject, context: string) => {
  const declaration =
    parsedDeclarations.get(declared) ??
    parseEntityDeclarationMetadata(declared, context);
  parsedDeclarations.set(declared, declaration);
  return declaration;
};

const classificationPolicyGapKinds = (
  policies: EntityDeclarationMetadata["capabilities"]["classificationPolicies"],
  context: string,
): Readonly<Record<string, "missing" | "defect">> => {
  const entries = policies.flatMap((policy) =>
    policy.target
      ? []
      : policy.fields.flatMap((field) => {
          if (!field.gap) return [];
          const outcomes = [...Object.values(field.byValue), field.otherwise];
          const hasRequired = outcomes.includes("required");
          const hasRefused = outcomes.includes("not_allowed");
          if (hasRequired && hasRefused)
            throw new EntityDeclarationError(
              `${context}.classificationPolicies.${field.field}.gap ${field.gap} mixes required and not_allowed outcomes.`,
            );
          return [[field.gap, hasRequired ? "missing" : "defect"] as const];
        }),
  );
  return Object.fromEntries(entries);
};

const assertPolicyGapChecksExist = (
  gaps: Readonly<Record<string, "missing" | "defect">>,
  dataQuality: EntityDeclarationMetadata["capabilities"]["dataQuality"],
  context: string,
): void => {
  for (const gap of Object.keys(gaps)) {
    if (dataQuality?.checks.some((check) => check.id === gap)) continue;
    throw new EntityDeclarationError(
      `${context}.classificationPolicies gap ${gap} must name a declared data-quality check.`,
    );
  }
};

const BASE_FILTER_DESCRIPTOR = {
  field: null,
  optionsRef: null,
  optionsKey: null,
  label: null,
  schemaDescription: null,
  deriveSchema: false,
  schemaFromRead: false,
  brandRef: null,
  expandRef: null,
  schemaRef: null,
  stored: null,
  anyOf: null,
  derived: null,
  range: null,
  nullable: null,
  sentinels: null,
  match: null,
  exclude: null,
  subtree: null,
  currentMember: false,
  singleValue: null,
  exclusiveGroup: null,
  aliasOf: null,
} satisfies Omit<
  FilterDescriptor,
  "columnId" | "urlKey" | "kind" | "placeholder" | "options" | "wire"
>;

/**
 * The Inherited / Set here filter each `resolution.inherit` field implies;
 * its derived value is compiled in `compileListFields`.
 */
const inheritanceFilterDescriptors = (
  fields: readonly EntityField[],
): FilterDescriptor[] =>
  fields.flatMap((field) => {
    if (!field.resolution?.inherit) return [];
    const key = inheritanceSourceKey(field.key);
    return [
      {
        ...BASE_FILTER_DESCRIPTOR,
        columnId: key,
        urlKey: key,
        kind: "multiselect",
        placeholder: `Filter ${field.label.toLowerCase()} source...`,
        options: INHERITANCE_SOURCES.map((value) => ({
          value,
          label: INHERITANCE_SOURCE_LABELS[value],
        })),
        label: `${field.label} source`,
        schemaDescription: `inherited: the ${field.label.toLowerCase()} comes from its sources; set: this record decides it, including an explicit none`,
        deriveSchema: true,
        derived: key,
        wire: { kind: "param", name: key },
      },
    ];
  });

/**
 * The `PHASE_GROUPING_KEY` filter `presentation.state` implies; its derived
 * value is compiled in `compileListFields`. Without `recentBy` the finished
 * phase is unbounded, so there is no `older`.
 */
const phaseFilterDescriptors = (
  state: EntityDeclarationMetadata["presentation"]["state"],
): FilterDescriptor[] => {
  if (state === null) return [];
  const phases = LIST_PHASES.filter(
    (phase) => phase !== "older" || state.recentBy !== undefined,
  );
  return [
    {
      ...BASE_FILTER_DESCRIPTOR,
      columnId: PHASE_GROUPING_KEY,
      urlKey: PHASE_GROUPING_KEY,
      kind: "multiselect",
      placeholder: "Filter by phase...",
      options: phases.map((value) => ({
        value,
        label: LIST_PHASE_LABELS[value],
      })),
      label: "Phase",
      // The enum names the phases; this says only what places a record in one.
      schemaDescription: [
        `needs: waits on a member${state.stalled === undefined ? "" : " or stalled"}`,
        ...(state.recentBy === undefined
          ? []
          : [`older: finished over ${state.recentDays} days ago`]),
      ].join("; "),
      deriveSchema: true,
      derived: PHASE_GROUPING_KEY,
      wire: { kind: "param", name: PHASE_GROUPING_KEY },
    },
  ];
};

const validateStoredTotalResults = (
  declaration: EntityDeclarationMetadata,
  declaredFieldModel: EntityFieldModel,
  context: string,
): void => {
  for (const total of declaration.presentation.list?.totals ?? []) {
    for (const resultKey of total.requiresResults ?? []) {
      const derived = declaredFieldModel.derived[resultKey];
      const root =
        declaredFieldModel.stored[resultKey] ??
        (derived && "stored" in derived ? derived.stored : undefined);
      if (!root || ("publishes" in root && root.publishes !== "derivedValue"))
        throw new EntityDeclarationError(
          `${context}.presentation.list.totals.${total.id}: ${resultKey} must publish a stored derived value.`,
        );
    }
  }
};

function compileSearchKeywords(
  declaration: EntityDeclarationMetadata,
  fieldModel: CompiledEntity["fieldModel"],
  context: string,
) {
  return (declaration.model?.fields ?? []).flatMap((field) => {
    if (!field.searchKeyword) return [];
    const stored = fieldModel.storage.find((item) => item.key === field.key);
    if (
      !declaration.search.enabled ||
      !stored ||
      !field.output ||
      (field.kind !== "text" && field.kind !== "enum")
    ) {
      throw new EntityDeclarationError(
        `${context}.fields[${field.key}].searchKeyword requires a searchable public text or enum column.`,
      );
    }
    return [stored.column];
  });
}

export const compileEntity = (
  value: unknown,
  index: number,
): CompiledEntity => {
  const context = `ENTITY_DECLARATIONS[${index}]`;
  const raw = objectValue(value, context);
  return compileParsedEntity(raw, parsedEntity(raw, index), index);
};

export function parsedEntity(raw: DeclarationObject, index: number) {
  try {
    return parseDeclaration(raw, `ENTITY_DECLARATIONS[${index}]`);
  } catch (error) {
    if (error instanceof Error) throw new EntityDeclarationError(error.message);
    throw error;
  }
}

const compileParsedEntity = (
  raw: DeclarationObject,
  parsed: EntityDeclarationMetadata,
  index: number,
): CompiledEntity => {
  const context = `ENTITY_DECLARATIONS[${index}]`;
  const declaration = resolveDefaultContracts(parsed);
  const rawReadSchemas =
    declaration.readSchemas ?? defaultReadSchemas(declaration);
  const key = declaration.key;
  if (!/^[a-z][a-zA-Z-]*$/.test(key)) {
    throw new EntityDeclarationError(
      `${context}.key must be lower-camel-case or kebab-case.`,
    );
  }

  validateDeclarationCapabilities(declaration, context);
  normalizedDeclarationRelations(declaration.relations, context);
  const mcpActions = compileMcpActions(declaration, context);
  const descriptor = declarationDescriptor(declaration, context, mcpActions);
  const readSchemas = {
    output: rawReadSchemas.output,
    list:
      declaration.fields !== null && declaration.route !== null
        ? withEntityListMedia(rawReadSchemas.list)
        : rawReadSchemas.list,
    detail:
      declaration.fields !== null && declaration.table !== null
        ? withEntityDetailMedia(rawReadSchemas.detail)
        : rawReadSchemas.detail,
  };

  const machineryList =
    declaration.table !== null &&
    declaration.identifiers.shortcode !== null &&
    declaration.model !== undefined;
  const declaredFieldModel = compileFieldModel(
    machineryList && declaration.model
      ? {
          ...declaration.model,
          derived: {
            ...declaration.model.derived,
            machineryStage: { type: "enum", options: [...kernelStage.options] },
            machineryActor: { type: "text" },
          },
          sort: declaration.model.sort
            ? {
                ...declaration.model.sort,
                fields: [
                  ...declaration.model.sort.fields,
                  "machineryStage",
                  "machineryActor",
                ],
              }
            : declaration.model.sort,
        }
      : declaration.model,
    `${context}.model`,
    declaration.relations,
    key,
    declaration.presentation.titleField,
    declaration.storage?.indexes ?? [],
    readSchemas,
  );
  const table = compileEntityTable(declaration, declaredFieldModel, context);
  validateStoredTotalResults(declaration, declaredFieldModel, context);
  const { operationOwners } = declaration.capabilities;
  validateTitleField(
    declaration.presentation.titleField,
    declaredFieldModel,
    key,
    context,
  );
  if (declaredFieldModel.fields.some((field) => field.readKey !== null)) {
    for (const surface of ["list", "detail"] as const) {
      if (
        !(
          schemaAtReadPath(
            readSchemas[surface],
            declaration.presentation.titleField,
          ) instanceof z.ZodString
        )
      )
        throw new EntityDeclarationError(
          `${key}.presentation.titleField is unavailable as text in the actual ${surface} schema.`,
        );
    }
  }
  const filters = declaration.filters;
  const filterAudit =
    filters.audit ??
    (descriptor.auditable === true && declaration.table !== null);
  const filterSchema =
    filters.schema === null
      ? null
      : { module: filters.schema.module, export: filters.schema.export };
  // A stored reference already owns its target and identifier policy. Ordinary
  // repositories use that fact for filtering without a second enrollment.
  const defaultReferenceFilters: RawFilterDescriptor[] =
    declaration.extensions.ports.repository === null
      ? declaredFieldModel.fields.flatMap((field) => {
          const reference = field.reference;
          if (
            field.kind !== "identifier" ||
            !reference ||
            reference.multiple ||
            !declaredFieldModel.storage.some(
              (stored) => stored.key === field.key && stored.reference !== null,
            ) ||
            filters.descriptors.some(
              (descriptor) => descriptor.columnId === field.key,
            )
          )
            return [];
          return [
            {
              columnId: field.key,
              kind: "idMulti",
              deriveSchema: true,
              placeholder: `Filter by ${field.label}...`,
              brandRef: { entity: reference.entity },
            },
          ];
        })
      : [];
  const declaredDescriptors = [
    ...filters.descriptors,
    ...defaultReferenceFilters,
    ...(machineryList
      ? ([
          {
            columnId: "machineryStage",
            kind: "multiselect",
            label: "Stage",
            placeholder: "Filter by stage",
            deriveSchema: true,
            derived: true,
            options: kernelStage.options.map((value) => ({
              value,
              label: kernelStageLabel(value),
            })),
          },
          {
            columnId: "machineryActor",
            kind: "text",
            label: "Actor",
            placeholder: "Filter by actor",
            deriveSchema: true,
            derived: true,
          },
        ] satisfies RawFilterDescriptor[])
      : []),
  ].map((value, index) =>
    filterDescriptor(
      value,
      declaredFieldModel.fields,
      declaredFieldModel.storage,
      Object.keys(declaredFieldModel.derived),
      `${context}.filters.descriptors[${index}]`,
    ),
  );
  for (const field of declaredFieldModel.fields) {
    for (const [scopeKind, filterKey] of Object.entries(
      field.explanation?.scopeFilters ?? {},
    )) {
      if (
        !entitySchema.safeParse(scopeKind).success ||
        !declaredDescriptors.some((filter) => filter.columnId === filterKey)
      )
        throw new EntityDeclarationError(
          `${context}.${field.key}: scope ${scopeKind} must bind an existing list filter (${filterKey}).`,
        );
    }
  }
  for (const descriptor of declaredDescriptors) {
    const group = descriptor.exclusiveGroup;
    if (
      group !== null &&
      declaredDescriptors.filter((peer) => peer.exclusiveGroup === group)
        .length < 2
    )
      throw new EntityDeclarationError(
        `${context}.filters ${descriptor.columnId} is alone in singleValue group ${group}; a group shares one value between several scopes.`,
      );
  }
  const policyGapKinds = classificationPolicyGapKinds(
    declaration.capabilities.classificationPolicies,
    context,
  );
  assertPolicyGapChecksExist(
    policyGapKinds,
    declaration.capabilities.dataQuality,
    context,
  );
  const {
    dataQuality,
    fieldModel,
    descriptors: filterDescriptors,
  } = compileDataQuality(
    declaration.capabilities.dataQuality,
    key,
    declaredFieldModel,
    declaredDescriptors,
    declaration.fields !== null,
    filterSchema !== null,
    context,
    policyGapKinds,
    declaration.table !== null,
  );
  const descriptorColumns = filterDescriptors.map(({ columnId }) => columnId);
  if (new Set(descriptorColumns).size !== descriptorColumns.length) {
    const repeated = descriptorColumns.filter(
      (columnId, index) => descriptorColumns.indexOf(columnId) !== index,
    );
    throw new EntityDeclarationError(
      `${context}.filters.descriptors contains duplicate columnId values: ${repeated.join(", ")}.`,
    );
  }
  if (
    filterAudit &&
    descriptorColumns.some(
      (columnId) => columnId === "createdAt" || columnId === "updatedAt",
    )
  ) {
    throw new EntityDeclarationError(
      `${context}.filters.audit duplicates an explicit createdAt or updatedAt descriptor.`,
    );
  }
  if (filterAudit && descriptor.auditable !== true) {
    throw new EntityDeclarationError(
      `${context}.filters.audit requires an auditable entity.`,
    );
  }
  const auditPresets = [
    { value: "30d", label: "Last 30 days" },
    { value: "90d", label: "Last 90 days" },
    { value: "ytd", label: "Year to date" },
    { value: "1y", label: "Last 12 months" },
  ];
  const auditDescriptors: FilterDescriptor[] = filterAudit
    ? (
        [
          {
            columnId: "createdAt",
            placeholder: "Filter by created date...",
            expandExport: "resolveCreatedDate",
            from: "createdFrom",
            to: "createdTo",
          },
          {
            columnId: "updatedAt",
            placeholder: "Filter by updated date...",
            expandExport: "resolveUpdatedDate",
            from: "updatedFrom",
            to: "updatedTo",
          },
        ] as const
      ).map(({ columnId, placeholder, expandExport, from, to }) => ({
        ...BASE_FILTER_DESCRIPTOR,
        columnId,
        urlKey: columnId,
        kind: "range",
        placeholder,
        options: auditPresets,
        expandRef: {
          module: "~/entity/filter-behavior",
          export: expandExport,
        },
        wire: { kind: "range", from, to },
      }))
    : [];
  const filterDescriptorsWithAudit = [
    ...filterDescriptors,
    ...phaseFilterDescriptors(declaration.presentation.state),
    ...inheritanceFilterDescriptors(declaredFieldModel.fields),
    ...auditDescriptors,
  ];
  const filterUrlKeys = filterDescriptorsWithAudit.map(({ urlKey }) => urlKey);
  if (new Set(filterUrlKeys).size !== filterUrlKeys.length) {
    throw new EntityDeclarationError(
      `${context}.filters.descriptors contains duplicate URL keys.`,
    );
  }
  const route = declaration.route;
  validateRouteCreate(route, fieldModel, context);
  const ports = declaration.extensions.ports;
  const inspector = compiledInspector(
    declaration,
    fieldModel,
    ports,
    context,
    readSchemas,
    filterDescriptorsWithAudit,
  );
  validateSavedViews(
    inspector.list.savedViews,
    fieldModel,
    filterDescriptorsWithAudit,
    inspector.list.views,
    `${context}.presentation.list.savedViews`,
  );
  validatePinnedFilters(
    inspector.list.initialFilter,
    new Map(
      filterDescriptorsWithAudit.map((filter) => [filter.columnId, filter]),
    ),
    `${context}.presentation.list.initialFilter`,
  );
  const shortcode = compiledShortcode(descriptor, context);
  booleanValue(
    required(descriptor, "auditable", `${context}.descriptor`),
    `${context}.descriptor.auditable`,
  );
  booleanValue(
    required(descriptor, "searchable", `${context}.descriptor`),
    `${context}.descriptor.searchable`,
  );
  booleanValue(
    required(descriptor, "embeddable", `${context}.descriptor`),
    `${context}.descriptor.embeddable`,
  );

  const contractValue = declaration.fields;
  const contract =
    contractValue === null
      ? null
      : (() => {
          const output = contractValue.output;
          const { list, detail } = contractValue;
          return {
            create: contractValue.create,
            update: contractValue.update,
            output,
            list,
            detail,
            mcpOutput: contractValue.mcpOutput ?? output,
            mcpList: contractValue.mcpList ?? list,
            mcpDetail:
              contractValue.mcpDetail ?? contractValue.mcpOutput ?? detail,
            embedded: withGalleryEmbedding(
              contractValue.embedded ?? [],
              declaration,
            ),
          };
        })();

  if (shortcode === null && contract !== null) {
    throw new EntityDeclarationError(
      `${context} cannot declare a contract without a shortcode.`,
    );
  }
  validateRouteRosters(
    declaration.key,
    route,
    contract,
    servesKernelGet({ contract, ports, table }),
    declaration.capabilities.timeline,
    context,
  );
  const relationMutations = declaration.relations.flatMap(
    (relation): RelationMutation[] =>
      relation.mutation === undefined
        ? []
        : [
            {
              entity: key,
              relation: relation.key,
              target: relation.target,
              source: relation.mutation.source,
              itemSchema: relation.mutation.itemSchema,
              rowSchema: relation.mutation.rowSchema,
              adapter: relation.mutation.adapter,
              audiences: relation.mutation.audiences,
            },
          ],
  );
  const relationLists = declaration.relations.flatMap((relation) => {
    const read = relation.list ?? relation.mutation;
    return read
      ? [
          {
            entity: key,
            relation: relation.key,
            rowSchema: read.rowSchema,
            adapter: read.adapter,
          },
        ]
      : [];
  });
  const bulkUpdateFields =
    declaration.capabilities.lifecycle !== "readOnly" &&
    contract?.update &&
    fieldModel.bulk.length > 0
      ? fieldModel.bulk
      : null;
  validateLifecycleAndResolve(
    declaration,
    fieldModel,
    shortcode !== null,
    context,
  );
  const compiled: CompiledEntity = {
    currentMember: declaration.identifiers.currentMember === true,
    readFields: [
      ...new Set(
        Object.values(rawReadSchemas).flatMap((schema) => {
          if (!(schema instanceof z.ZodObject))
            throw new EntityDeclarationError(
              `${key}.readSchemas must expose object projections.`,
            );
          return Object.keys(schema.shape);
        }),
      ),
    ],
    key,
    overrides: collectEntityOverrides(raw),
    shortcode,
    inspector,
    timeline: declaration.capabilities.timeline,
    suggestionFamilies: declaration.capabilities.suggestions,
    mergeFlow: declaration.capabilities.mergeFlow,
    mergeUndo: declaration.capabilities.mergeUndo,
    contract,
    descriptor,
    route,
    filterUrlKeys,
    filterSchema,
    filterAudit,
    filterDescriptors: filterDescriptorsWithAudit,
    listScopes: {
      scope: declaration.presentation.list.scope,
      scopes: declaration.presentation.list.scopes,
    },
    // Resolved across entities by `compileListFields`.
    listFields: {
      presentation: {},
      derived: {},
      rows: {},
      terms: {},
      inherit: {},
      chains: {},
      hierarchy: null,
      subtree: {},
      grouping: [],
      metrics: [],
      evidenceMetrics: [],
      scope: [],
      scopes: {},
    },
    bulkUpdateFields,
    ports,
    imagePolicy: declaration.capabilities.images,
    relations: declaration.relations,
    relationMutations,
    relationLists,
    lifecycle: {
      softDelete: declaration.capabilities.softDelete,
      delete: declaration.capabilities.delete,
      merge: declaration.capabilities.merge,
      readOnly: declaration.capabilities.lifecycle === "readOnly",
    },
    resolve: declaration.capabilities.resolve,
    mcpActions,
    operationOwners,
    fieldModel,
    table,
    dataQuality,
    searchKeywords: compileSearchKeywords(declaration, fieldModel, context),
    searchInputs: declaration.search.inputs,
    searchResultRole: declaration.search.resultRole,
    classificationPolicies: declaration.capabilities.classificationPolicies,
    analytics: declaration.analytics,
  };
  if (hasGenericListOperation(compiled)) {
    if (!(readSchemas.list instanceof z.ZodObject))
      throw new EntityDeclarationError(
        `${key}.readSchemas.list must be an object.`,
      );
  }
  return compiled;
};

export const validateEntityIdentities = (
  entities: readonly CompiledEntity[],
) => {
  const keys = new Set<string>();
  const prefixes = new Map<string, string>();
  for (const entity of entities) {
    if (keys.has(entity.key)) {
      throw new EntityDeclarationError(`Duplicate entity key ${entity.key}.`);
    }
    keys.add(entity.key);
    if (entity.shortcode !== null) {
      const owner = prefixes.get(entity.shortcode);
      if (owner !== undefined) {
        throw new EntityDeclarationError(
          `Canonical shortcode prefix ${entity.shortcode} for ${entity.key} conflicts with ${owner}.`,
        );
      }
      prefixes.set(entity.shortcode, `${entity.key} canonical prefix`);
    }
  }
  for (const entity of entities) {
    for (const field of entity.fieldModel.fields) {
      for (const source of field.provenance?.sources ?? []) {
        if (source.entity !== null && !keys.has(source.entity)) {
          throw new EntityDeclarationError(
            `${entity.key}.${field.key} provenance names undeclared entity ${source.entity}.`,
          );
        }
      }
    }
  }
};

/**
 * Validate dependent reference-picker scope declarations once the complete
 * entity roster is available.  Keeping this in the compiler means a picker
 * cannot silently send a source field or target filter that disappeared from
 * either entity's manifest.
 */
const validateReferenceScopes = (entities: readonly CompiledEntity[]): void => {
  const byKey = new Map(entities.map((entity) => [entity.key, entity]));
  for (const source of entities) {
    for (const field of source.fieldModel.fields) {
      const reference = field.reference;
      if (reference === null || reference.scope.length === 0) continue;
      const target = byKey.get(reference.entity);
      if (target === undefined)
        throw new EntityDeclarationError(
          `${source.key}.${field.key}.reference.scope targets undeclared entity ${reference.entity}.`,
        );
      for (const [index, binding] of reference.scope.entries()) {
        const context = `${source.key}.${field.key}.reference.scope[${index}]`;
        const sourceField = source.fieldModel.fields.find(
          (candidate) => candidate.key === binding.sourceField,
        );
        if (sourceField === undefined)
          throw new EntityDeclarationError(
            `${context}.sourceField ${binding.sourceField} is not declared on ${source.key}.`,
          );
        const targetField = target.fieldModel.fields.find(
          (candidate) => candidate.key === binding.targetField,
        );
        const targetFilter = target.filterDescriptors.find(
          (descriptor) =>
            descriptor.columnId === binding.targetField ||
            descriptor.field === binding.targetField,
        );
        if (targetField === undefined && targetFilter === undefined)
          throw new EntityDeclarationError(
            `${context}.targetField ${binding.targetField} is not declared as a field or filter on ${target.key}.`,
          );
        // Virtual filter parameters (for example Planting.activeOn) have no
        // model field to compare; their schema and URL contract are owned by
        // the target's filter declaration.
        if (targetField === undefined) continue;
        if (
          sourceField.kind !== targetField.kind ||
          sourceField.reference?.entity !== targetField.reference?.entity ||
          sourceField.reference?.multiple !== targetField.reference?.multiple
        )
          throw new EntityDeclarationError(
            `${context} maps incompatible fields ${source.key}.${sourceField.key} and ${target.key}.${targetField.key}.`,
          );
      }
    }
  }
};

const imagePolicyField = (
  entity: CompiledEntity,
  key: string,
  context: string,
): EntityField => {
  const field = entity.fieldModel.fields.find(
    (candidate) => candidate.key === key,
  );
  if (field === undefined)
    throw new EntityDeclarationError(
      `${context} references undeclared field ${key}.`,
    );
  return field;
};

export const imagePolicyPathTarget = (
  entities: readonly CompiledEntity[],
  source: CompiledEntity,
  path: readonly string[],
  context: string,
): CompiledEntity => {
  let current = source;
  for (const [index, key] of path.entries()) {
    const relation = current.relations.find(
      (candidate) => candidate.key === key,
    );
    if (relation === undefined)
      throw new EntityDeclarationError(
        `${context}.relationPath[${index}] references undeclared relation ${current.key}.${key}.`,
      );
    const target = entities.find((entity) => entity.key === relation.target);
    if (target === undefined)
      throw new EntityDeclarationError(
        `${context}.relationPath[${index}] targets undeclared entity ${relation.target}.`,
      );
    current = target;
  }
  return current;
};

/**
 * A gallery's public `images` read embeds live Images on every projection unless
 * the declaration narrows it with its own binding.
 */
const withGalleryEmbedding = (
  embedded: NonNullable<CompiledEntity["contract"]>["embedded"],
  declaration: EntityDeclarationMetadata,
): NonNullable<CompiledEntity["contract"]>["embedded"] =>
  declaration.capabilities.images.storage === "gallery" &&
  declaration.model?.fields.some(
    ({ key, output, validation }) =>
      key === "images" && output && validation.read !== null,
  ) &&
  !embedded.some(({ path }) => path.length === 1 && path[0] === "images")
    ? [
        {
          path: ["images"],
          entity: "image",
          projections: [
            "output",
            "list",
            "detail",
            "mcpOutput",
            "mcpList",
            "mcpDetail",
          ],
        },
        ...embedded,
      ]
    : embedded;

type ImageIngressRoute = CompiledEntity["imagePolicy"]["ingress"][number];
type ImageIngressBinding = Extract<
  ImageIngressRoute,
  { kind: "createRelated" } | { kind: "createSelf" }
>["bindings"][number];

const constantMatchesImageField = (
  value: Extract<ImageIngressBinding, { from: "constant" }>["value"],
  field: EntityField,
): boolean => {
  if (value === null) return field.nullable;
  if (field.kind === "number") return Number(value) === value;
  if (field.kind === "boolean") return value === true || value === false;
  return (
    ["text", "enum", "date", "timestamp"].includes(field.kind) &&
    String(value) === value
  );
};

const validateSourceIdImageBinding = (
  entity: CompiledEntity,
  targetField: EntityField,
  multiple: boolean,
  context: string,
): void => {
  if (
    targetField.kind !== "identifier" ||
    targetField.reference?.entity !== entity.key ||
    targetField.reference.multiple !== multiple
  )
    throw new EntityDeclarationError(
      `${context} ${multiple ? "source-id-list" : "source-id"} requires a ${multiple ? "multiple" : "singular"} ${entity.key} reference target field.`,
    );
};

const validateSourceFieldImageBinding = (
  entity: CompiledEntity,
  target: CompiledEntity,
  binding: Extract<ImageIngressBinding, { from: "source-field" }>,
  targetField: EntityField,
  context: string,
): void => {
  const sourceField = imagePolicyField(entity, binding.sourceField, context);
  if (
    sourceField.kind !== targetField.kind ||
    sourceField.reference?.entity !== targetField.reference?.entity ||
    sourceField.reference?.multiple !== targetField.reference?.multiple
  )
    throw new EntityDeclarationError(
      `${context} source-field ${binding.sourceField} is incompatible with ${target.key}.${binding.field}.`,
    );
};

const validateRelationItemsImageBinding = (
  entity: CompiledEntity,
  binding: Extract<ImageIngressBinding, { from: "relation-items" }>,
  targetField: EntityField,
  context: string,
): void => {
  if (targetField.kind !== "json")
    throw new EntityDeclarationError(
      `${context} relation-items requires a json target field.`,
    );
  if (binding.item.from === "source-field") {
    if (binding.item.sourceField === undefined)
      throw new EntityDeclarationError(
        `${context} relation-items source-field requires sourceField.`,
      );
    imagePolicyField(entity, binding.item.sourceField, context);
  }
  if (binding.item.from === "constant" && binding.item.value === undefined)
    throw new EntityDeclarationError(
      `${context} relation-items constant requires value.`,
    );
};

const validateImageBinding = (
  entity: CompiledEntity,
  target: CompiledEntity,
  binding: ImageIngressBinding,
  context: string,
): void => {
  const targetField = imagePolicyField(target, binding.field, context);
  if (binding.from === "source-id") {
    validateSourceIdImageBinding(entity, targetField, false, context);
    return;
  }
  if (binding.from === "source-id-list") {
    validateSourceIdImageBinding(entity, targetField, true, context);
    return;
  }
  if (binding.from === "source-field") {
    validateSourceFieldImageBinding(
      entity,
      target,
      binding,
      targetField,
      context,
    );
    return;
  }
  if (binding.from === "capture-date") {
    if (!["date", "timestamp"].includes(targetField.kind))
      throw new EntityDeclarationError(
        `${context} capture-date requires a date or timestamp target field.`,
      );
    return;
  }
  if (binding.from === "constant") {
    if (!constantMatchesImageField(binding.value, targetField))
      throw new EntityDeclarationError(
        `${context} constant is incompatible with ${target.key}.${binding.field}.`,
      );
    return;
  }
  validateRelationItemsImageBinding(entity, binding, targetField, context);
};

type ConditionalImageIngressChoice = Exclude<
  ImageIngressRoute["choice"],
  string
>;

/** `allowInTypeGuards` (`vite.config.ts`) permits `typeof` only inside a declared type
 * predicate — this is the one place that decodes the union so nothing downstream re-checks it. */
export const isConditionalChoice = (
  choice: ImageIngressRoute["choice"],
): choice is ConditionalImageIngressChoice => typeof choice === "object";

/** The resolved literal a client applies when no conditional predicate overrides it. */
const resolvedRouteChoice = (
  route: ImageIngressRoute,
): "primary" | "alternate" | "prompt" =>
  isConditionalChoice(route.choice) ? route.choice.otherwise : route.choice;

/** `choice.primary.when`: `field` must be a declared enum field on the source entity and every
 * `oneOf` value a member of it — the same enum-membership pattern `validateImageRouting`'s
 * `lifecycleFilters` uses (`safeParse` against the field's own read schema). */
const validateConditionalPrimaryChoice = (
  entity: CompiledEntity,
  when: { field: string; oneOf: readonly string[] },
  context: string,
): void => {
  const field = imagePolicyField(entity, when.field, `${context}.primary.when`);
  if (field.kind !== "enum")
    throw new EntityDeclarationError(
      `${context}.primary.when.field ${when.field} must be a declared enum field.`,
    );
  if (new Set(when.oneOf).size !== when.oneOf.length)
    throw new EntityDeclarationError(
      `${context}.primary.when.oneOf contains duplicate values.`,
    );
  for (const value of when.oneOf) {
    if (field.validation.read?.safeParse(value).success !== true)
      throw new EntityDeclarationError(
        `${context}.primary.when.oneOf contains a value outside the declared enum.`,
      );
  }
};

const validateImageRouteBindings = (
  source: CompiledEntity,
  target: CompiledEntity,
  bindings: Extract<
    ImageIngressRoute,
    { kind: "createSelf" | "createRelated" }
  >["bindings"],
  routeContext: string,
): void => {
  const bound = new Set<string>();
  for (const binding of bindings) {
    if (bound.has(binding.field))
      throw new EntityDeclarationError(
        `${routeContext}.bindings assigns ${binding.field} more than once.`,
      );
    bound.add(binding.field);
    validateImageBinding(source, target, binding, `${routeContext}.bindings`);
  }
};

const validateCreateSelfRoute = (
  entity: CompiledEntity,
  route: Extract<ImageIngressRoute, { kind: "createSelf" }>,
  routeContext: string,
): void => {
  if (route.enabled) {
    if (route.disabledReason !== undefined)
      throw new EntityDeclarationError(
        `${routeContext}.disabledReason must be omitted when enabled is true.`,
      );
    if (entity.imagePolicy.storage === false)
      throw new EntityDeclarationError(
        `${routeContext} is enabled but ${entity.key} has no direct image storage to attach to.`,
      );
    // Weaker than the runtime lookup `createDestination` uses
    // (`ENTITY_KERNEL_BINDINGS[entity].schemas.createInput`/`repository.create`): the generator
    // runs before that generated file exists. `photo-import-route.adapter.unit.test.ts`
    // checks the runtime binding for every enabled creating route.
    if (entity.contract === null || entity.contract.create === null)
      throw new EntityDeclarationError(
        `${routeContext} is enabled but ${entity.key} has no create contract.`,
      );
  } else if (route.disabledReason === undefined) {
    throw new EntityDeclarationError(
      `${routeContext}.disabledReason is required when enabled is false.`,
    );
  }
  validateImageRouteBindings(entity, entity, route.bindings, routeContext);
};

/** Route-count invariants that only need the roster, not each route's shape. */
const validateImageIngressCardinality = (
  ingress: readonly ImageIngressRoute[],
  routing: CompiledEntity["imagePolicy"]["routing"],
  storage: CompiledEntity["imagePolicy"]["storage"],
  context: string,
): void => {
  const selfRoutes = ingress.filter((route) => route.kind === "self");
  const createSelfRoutes = ingress.filter(
    (route) => route.kind === "createSelf",
  );
  if (ingress.length > 0 && routing === null)
    throw new EntityDeclarationError(
      `${context}.routing is required when ingress routes are declared.`,
    );
  if (storage === false && selfRoutes.length !== 0)
    throw new EntityDeclarationError(
      `${context}.ingress self requires direct image storage.`,
    );
  if (storage !== false && selfRoutes.length !== 1)
    throw new EntityDeclarationError(
      `${context}.ingress requires exactly one self route for direct image storage.`,
    );
  if (createSelfRoutes.length > 1)
    throw new EntityDeclarationError(
      `${context}.ingress may declare at most one createSelf route.`,
    );
  // Makes "which entities could create from a photo, and why not" explicit in the manifest
  // rather than an absence a client has to notice on its own.
  if (storage !== false && createSelfRoutes.length !== 1)
    throw new EntityDeclarationError(
      `${context}.ingress requires exactly one createSelf route for direct image storage.`,
    );
};

/** `choice` cardinality: at most one unconditional and one conditional primary, and any
 * route resolving to "alternate" (directly or via a conditional's `otherwise`) needs a
 * primary to be the alternative TO. */
const validateImageChoiceConsistency = (
  ingress: readonly ImageIngressRoute[],
  context: string,
): void => {
  const enabled = ingress.filter(
    (route) => route.kind !== "createSelf" || route.enabled,
  );
  const unconditionalPrimaryRoutes = enabled.filter(
    (route) => route.choice === "primary",
  );
  const conditionalPrimaryRoutes = enabled.filter((route) =>
    isConditionalChoice(route.choice),
  );
  if (unconditionalPrimaryRoutes.length > 1)
    throw new EntityDeclarationError(
      `${context}.ingress may declare at most one primary route.`,
    );
  if (conditionalPrimaryRoutes.length > 1)
    throw new EntityDeclarationError(
      `${context}.ingress may declare at most one conditional-primary route.`,
    );
  if (
    enabled.some((route) => resolvedRouteChoice(route) === "alternate") &&
    unconditionalPrimaryRoutes.length === 0
  )
    throw new EntityDeclarationError(
      `${context}.ingress alternate routes require a primary route or must be prompt routes.`,
    );
};

/** One route's shape: ownership, its `choice.primary.when` predicate (if conditional), and
 * its kind-specific target/binding rules. */
const validateImageIngressRoute = (
  entities: readonly CompiledEntity[],
  entity: CompiledEntity,
  route: ImageIngressRoute,
  routeOwners: Map<string, string>,
  context: string,
): void => {
  const routeOwner = routeOwners.get(route.routeId);
  if (routeOwner !== undefined)
    throw new EntityDeclarationError(
      `${context}.ingress routeId ${route.routeId} conflicts with ${routeOwner}.capabilities.images.ingress.`,
    );
  routeOwners.set(route.routeId, entity.key);
  const routeContext = `${context}.ingress.${route.routeId}`;
  if (isConditionalChoice(route.choice))
    validateConditionalPrimaryChoice(
      entity,
      route.choice.primary.when,
      routeContext,
    );
  if (route.kind === "self") return;
  if (route.kind === "createSelf") {
    validateCreateSelfRoute(entity, route, routeContext);
    return;
  }
  const target = imagePolicyPathTarget(
    entities,
    entity,
    route.relationPath,
    routeContext,
  );
  if (target.imagePolicy.storage === false)
    throw new EntityDeclarationError(
      `${routeContext} targets ${target.key}, which has no direct image storage.`,
    );
  if (route.kind !== "createRelated") return;
  validateImageRouteBindings(entity, target, route.bindings, routeContext);
};

const validateImageIngress = (
  entities: readonly CompiledEntity[],
  entity: CompiledEntity,
  routeOwners: Map<string, string>,
): void => {
  const { ingress, routing, storage } = entity.imagePolicy;
  const context = `${entity.key}.capabilities.images`;
  validateImageIngressCardinality(ingress, routing, storage, context);
  for (const route of ingress) {
    validateImageIngressRoute(entities, entity, route, routeOwners, context);
  }
  validateImageChoiceConsistency(ingress, context);
};

const validateImageDisplaySources = (
  entities: readonly CompiledEntity[],
  entity: CompiledEntity,
): void => {
  const context = `${entity.key}.capabilities.images`;
  const ruleIds = new Set<string>();
  for (const [index, source] of entity.imagePolicy.displaySources.entries()) {
    const sourceContext = `${context}.displaySources[${index}]`;
    const target = imagePolicyPathTarget(
      entities,
      entity,
      source.relationPath,
      sourceContext,
    );
    if (target.key !== "image" && target.imagePolicy.storage === false) {
      throw new EntityDeclarationError(
        `${sourceContext} targets ${target.key}, which owns no image storage; declare an explicit path to an image-bearing entity.`,
      );
    }
    const ruleId =
      source.ruleId ?? `${entity.key}.${source.relationPath.join(".")}`;
    if (ruleIds.has(ruleId)) {
      throw new EntityDeclarationError(
        `${sourceContext} has duplicate ruleId "${ruleId}".`,
      );
    }
    ruleIds.add(ruleId);
    if (source.orderByField !== null) {
      imagePolicyField(
        target,
        source.orderByField,
        `${sourceContext}.orderByField`,
      );
    }
  }
};

const validateImageVisualEvidence = (
  entities: readonly CompiledEntity[],
  entity: CompiledEntity,
): void => {
  const routing = entity.imagePolicy.routing;
  if (routing === null) return;
  const context = `${entity.key}.capabilities.images.routing`;
  const seenPaths = new Set<string>();
  for (const [index, evidence] of routing.visualEvidence.entries()) {
    const evidenceContext = `${context}.visualEvidence[${index}]`;
    const pathKey = evidence.relationPath.join(".");
    if (seenPaths.has(pathKey))
      throw new EntityDeclarationError(
        `${evidenceContext}.relationPath duplicates another visual-evidence path.`,
      );
    seenPaths.add(pathKey);
    const target = imagePolicyPathTarget(
      entities,
      entity,
      evidence.relationPath,
      evidenceContext,
    );
    // PhotoVisualEvidenceMatcher.directGalleryURLs only reads attachment-role (gallery) images;
    // a cover/logo-storage target can never surface a URL, so evidence pointed at one would
    // silently never fire.
    if (target.imagePolicy.storage !== "gallery")
      throw new EntityDeclarationError(
        `${evidenceContext} targets ${target.key}, which does not have gallery image storage.`,
      );
  }
};

/**
 * No classifier label may belong to two categories' BASE lists: a label that did would make
 * a photo hit ambiguous between categories before any entity ever contributes a member label.
 * Runs once over the static category catalog (`packages/schemas/src/photo-categories.ts`),
 * independent of which entities are compiled.
 */
const validatePhotoCategoryLabels = (
  categories: Readonly<Record<string, { classifierLabels: readonly string[] }>>,
): void => {
  const owner = new Map<string, string>();
  for (const [key, category] of Object.entries(categories)) {
    for (const label of category.classifierLabels) {
      const existing = owner.get(label);
      if (existing !== undefined)
        throw new EntityDeclarationError(
          `photoCategories.${key} classifierLabel "${label}" also appears in photoCategories.${existing}.`,
        );
      owner.set(label, key);
    }
  }
};

const validateImageRouting = (entity: CompiledEntity): void => {
  const { routing } = entity.imagePolicy;
  if (routing === null) return;
  const context = `${entity.key}.capabilities.images.routing`;
  // `category` is schema-optional (`imageRoutingMetadataSchema`) purely so a missing value
  // reaches here — with the entity's key in hand — instead of failing during the raw
  // declaration parse, where only a declaration index is known. An unrecognized category
  // value still fails at the schema's `z.enum`, before this ever runs.
  if (routing.category === undefined)
    throw new EntityDeclarationError(`${context}.category is required.`);
  const validateFields = (
    keys: readonly string[],
    allowed: readonly EntityField["kind"][],
    name: string,
  ): void => {
    if (new Set(keys).size !== keys.length)
      throw new EntityDeclarationError(
        `${context}.${name} contains duplicates.`,
      );
    for (const key of keys) {
      const field = imagePolicyField(entity, key, `${context}.${name}`);
      if (!allowed.includes(field.kind))
        throw new EntityDeclarationError(
          `${context}.${name}.${key} has incompatible ${field.kind} field type.`,
        );
    }
  };
  validateFields(
    routing.candidateFields,
    ["text", "text-array", "enum"],
    "candidateFields",
  );
  if (new Set(routing.temporalFields).size !== routing.temporalFields.length)
    throw new EntityDeclarationError(
      `${context}.temporalFields contains duplicates.`,
    );
  for (const path of routing.temporalFields) {
    const [root, endpoint, extra] = path.split(".");
    const field = imagePolicyField(
      entity,
      root ?? path,
      `${context}.temporalFields`,
    );
    const valid =
      endpoint === undefined
        ? field.kind === "date" || field.kind === "timestamp"
        : field.kind === "dateRange" &&
          (endpoint === "start" || endpoint === "end") &&
          extra === undefined;
    if (!valid || !entity.fieldModel.output.includes(field.key))
      throw new EntityDeclarationError(
        `${context}.temporalFields.${path} must read a public calendar date or timestamp.`,
      );
  }
  if (routing.captureDayFilter !== null) {
    const hasFilter = entity.filterDescriptors.some(
      (descriptor) => descriptor.columnId === routing.captureDayFilter,
    );
    if (!hasFilter) {
      throw new EntityDeclarationError(
        `${context}.captureDayFilter "${routing.captureDayFilter}" is not a declared filter on ${entity.key}.`,
      );
    }
  }
  validateFields(
    routing.signals.ocrFields,
    ["text", "text-array"],
    "signals.ocrFields",
  );
  for (const filter of routing.lifecycleFilters) {
    const field = imagePolicyField(
      entity,
      filter.field,
      `${context}.lifecycleFilters`,
    );
    if (!["boolean", "enum", "text"].includes(field.kind))
      throw new EntityDeclarationError(
        `${context}.lifecycleFilters.${filter.field} has incompatible ${field.kind} field type.`,
      );
    const values = "oneOf" in filter ? filter.oneOf : [filter.equals];
    if (
      field.kind === "enum" &&
      values.some(
        (value) => field.validation.read?.safeParse(value).success !== true,
      )
    )
      throw new EntityDeclarationError(
        `${context}.lifecycleFilters.${filter.field} contains a value outside the declared enum.`,
      );
    if (new Set(values.map(String)).size !== values.length)
      throw new EntityDeclarationError(
        `${context}.lifecycleFilters.${filter.field} contains duplicate values.`,
      );
  }
};

/** Validate image routes after the complete relationship graph is available. */
const validateImagePolicies = (entities: readonly CompiledEntity[]): void => {
  const routeOwners = new Map<string, string>();
  for (const entity of entities) {
    validateImageIngress(entities, entity, routeOwners);
    validateImageDisplaySources(entities, entity);
    validateImageVisualEvidence(entities, entity);
    validateImageRouting(entity);
  }
};

/** `Product.brandVendorId` out of a one-step outgoing path, else null. */
const referenceField = (
  relation: CompiledEntity["relations"][number],
): string | null => {
  if (
    relation.cardinality !== "one" ||
    relation.provenance.kind !== "local-path"
  )
    return null;
  const [step, ...further] = relation.provenance.steps;
  return step?.direction === "outgoing" && further.length === 0
    ? (step.edge.split(".")[1] ?? null)
    : null;
};

export const isTraversableProvenanceKind = (kind: string): boolean =>
  kind === "local-path" || kind === "query";

/** The one resolved catalog every renderer, metadata slice and check reads. */
const resolveRecordPages = (
  entities: readonly CompiledEntity[],
): CompiledEntity[] => {
  const keys = new Set(entities.map(({ key }) => key));
  return entities.map((entity) => {
    const { pageSections, pageFacts, detail } = entity.inspector;
    for (const { id, whenEmpty } of pageSections)
      if (whenEmpty?.startsWith("create:") && !keys.has(whenEmpty.slice(7)))
        throw new EntityDeclarationError(
          `${entity.key}.presentation.sections[${id}] whenEmpty names ${whenEmpty}, which is not an entity.`,
        );
    const { storage, displaySources } = entity.imagePolicy;
    const page = resolveRecordPage({
      ...pageFacts,
      entity: entity.key,
      sections: pageSections,
      actions: detail.hero.actions,
      relations: entity.relations.map((relation) => {
        const provenance = [
          relation.provenance,
          ...(relation.sources ?? []).map((source) => source.provenance),
        ].map(({ kind }) => kind);
        return {
          key: relation.key,
          label: relation.label,
          target: relation.target,
          cardinality: relation.cardinality,
          connectable: provenance.some(isTraversableProvenanceKind),
          counted: isCountedRelation({
            graph: inEntityGraph(entity),
            filtered: relation.key in detail.relationFilterOverrides,
            provenance,
          }),
          field: referenceField(relation),
        };
      }),
      indirectViews: indirectConnectionViews(entity.key),
      reports: reportSlot.options.filter(
        (slot) =>
          slot.startsWith(`${entity.key}.`) &&
          !isOperatorSlot(slot) &&
          !isCollectionReport(slot),
      ),
      photos:
        storage === "gallery"
          ? "gallery"
          : displaySources.length > 0
            ? "strip"
            : null,
      timeline: entity.timeline !== null,
      checks: entity.dataQuality?.checks ?? [],
    });
    return { ...entity, inspector: { ...entity.inspector, page } };
  });
};

export const compileEntityDeclarations = (
  declarations: readonly unknown[],
): CompiledEntity[] => {
  if (declarations.length === 0)
    throw new EntityDeclarationError("Entity declarations must not be empty.");
  const raw = declarations.map((value, index) =>
    objectValue(value, `ENTITY_DECLARATIONS[${index}]`),
  );
  const compiled = deriveInverseRelations(raw.map(parsedEntity)).map(
    (declaration, index) =>
      compileParsedEntity(raw[index]!, declaration, index),
  );
  const planned = resolveRelationSectionPlans(
    compileListFields(
      validateDataQualityDeclarations(deriveRelationSections(compiled)),
    ),
  );
  validateRelationSections(planned);
  const entities = resolveRecordPages(planned);
  const routes = new Set<string>();
  for (const entity of entities) {
    if (entity.descriptor.browserRoutes === false) continue;
    for (const [name, route] of Object.entries(browserRoutes(entity).routes)) {
      if (name === "create") continue;
      if (routes.has(route))
        throw new EntityDeclarationError(`Duplicate browser route ${route}.`);
      routes.add(route);
    }
  }
  for (const entity of entities) {
    for (const view of entity.inspector.list.savedViews) {
      if (view.view !== "pivot") continue;
      const usable = view.groupBy.filter(({ key }) =>
        entity.listFields.grouping.some(
          (choice) => choice.key === key && choice.reason === null,
        ),
      );
      if (usable.length < 2 || usable.length !== view.groupBy.length)
        throw new EntityDeclarationError(
          `${entity.key}.${view.id}: a Pivot view groups by at least two usable choices.`,
        );
    }
    for (const view of entity.inspector.list.views) {
      if (typeof view !== "object" || view.kind !== "board") continue;
      if (!view.groupings.includes(view.groupBy))
        throw new EntityDeclarationError(
          `${entity.key}.${view.id}: default grouping must be offered.`,
        );
      for (const key of view.groupings) {
        const choice = entity.listFields.grouping.find(
          (choice) => choice.key === key,
        );
        if (!choice || choice.reason !== null || !choice.filter)
          throw new EntityDeclarationError(
            `${entity.key}.${view.id}: unusable board grouping ${key}: ${choice?.reason ?? "no declared filter"}`,
          );
      }
      const fields = new Set(
        entity.fieldModel.fields.map((field) => field.key),
      );
      for (const key of view.cardFields)
        if (!fields.has(key))
          throw new EntityDeclarationError(
            `${entity.key}.${view.id}: unknown card field ${key}.`,
          );
      for (const term of view.sort)
        if (!entity.fieldModel.sort?.fields.includes(term.orderBy))
          throw new EntityDeclarationError(
            `${entity.key}.${view.id}: unsupported board sort ${term.orderBy}.`,
          );
    }
  }
  validateEntityIdentities(entities);
  for (const entity of entities) {
    for (const field of entity.fieldModel.fields) {
      for (const backing of field.control?.suggest?.backedBy ?? []) {
        if (!("entity" in backing)) continue;
        const viaField = entity.fieldModel.fields.find(
          (candidate) => candidate.key === backing.via,
        );
        if (viaField?.reference?.entity !== backing.entity)
          throw new EntityDeclarationError(
            `${entity.key}.${field.key}.control.suggest.backedBy via ${backing.via} must reference ${backing.entity}.`,
          );
        const target = entities.find(
          (candidate) => candidate.key === backing.entity,
        );
        if (!target)
          throw new EntityDeclarationError(
            `${entity.key}.${field.key}.control.suggest.backedBy names unknown entity ${backing.entity}.`,
          );
        if (
          !target.fieldModel.storage.some(
            (stored) => stored.key === backing.column,
          )
        )
          throw new EntityDeclarationError(
            `${entity.key}.${field.key}.control.suggest.backedBy column ${backing.entity}.${backing.column} is not stored.`,
          );
      }
    }
  }
  validateReferenceScopes(entities);
  validatePhotoCategoryLabels(photoCategories);
  validateImagePolicies(entities);
  validateClassificationPolicies(entities);
  return entities;
};
