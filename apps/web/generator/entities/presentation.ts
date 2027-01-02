import { displayItems } from "@cubby/schemas/entity-definitions/label-field";
import { z } from "zod";
import {
  requireNativeCoverage,
  rendererReadInputs,
} from "@cubby/schemas/compiler/native-coverage";
import type {
  EntityFieldModelMetadata,
  RawReadSchemas,
} from "@cubby/schemas/entity-definitions/definition";
import { IMAGE_FIELD_KEYS } from "@cubby/schemas/compiler/image-field-keys";
import { curatedConnectionViews } from "@cubby/schemas/compiler/connected-view-definitions";
import { listViewId } from "@cubby/schemas/entity-definitions/presentation-types";
import type { DeclaredSection } from "@cubby/schemas/entity-definitions/sections";
import { MAX_PAGE_SIZE } from "@cubby/schemas/pagination";
import type { OutputKey } from "@cubby/schemas/record-page";
import { relationSectionPlanSchema } from "@cubby/schemas/entity-definitions/relation-plan";
import type {
  CompiledEditSection,
  CompiledRecordGlyph,
} from "@cubby/schemas/entity-definitions/definition-constants";
import type { EntityPresentation } from "@cubby/schemas/entity-definitions/presentation-types";
import type { EntityDeclarationMetadata } from "@cubby/schemas/entity-definitions/definition";
import { EntityDeclarationError } from "./declaration-types.ts";
import { entityEmoji } from "../icons.ts";
import type {
  CompiledEntity,
  CompiledPresentation,
  EntityField,
  EntityFieldModel,
} from "./declaration-types.ts";

type PresentationFacts = Readonly<{
  entityKey: string;
  fieldModel: EntityFieldModel;
  relations: EntityDeclarationMetadata["relations"];
  capabilities: EntityDeclarationMetadata["capabilities"];
  ports: CompiledEntity["ports"];
  hasUpdate: boolean;
  readSchemas: RawReadSchemas;
}>;

type Surface = "list" | "detail";
const PATH =
  /^[A-Za-z_]\w*(?:\[(?:\d*)\])*(?:\.[A-Za-z_]\w*(?:\[(?:\d*)\])*)*$/u;

/** Resolve only the existing read-path grammar; never execute schemas to invent sample data. */
export function schemaAtReadPath(
  schema: z.ZodType,
  path: string,
  exactSchema?: z.ZodType,
): z.ZodType | null {
  if (!PATH.test(path)) return null;
  const steps = [...path.matchAll(/([A-Za-z_]\w*)|\[(\d*)\]/gu)].map(
    (match) => match[1] ?? (match[2] === "" ? null : Number(match[2])),
  );
  const agrees = (leaf: z.ZodType | null, first: z.ZodType) =>
    exactSchema !== undefined
      ? leaf === first
      : leaf?._zod.def.type === first._zod.def.type;
  const active = new WeakMap<z.ZodType, Set<number>>();
  const walk = (current: z.ZodType, position: number): z.ZodType | null => {
    const seen = active.get(current) ?? new Set<number>();
    if (seen.has(position)) return null;
    seen.add(position);
    active.set(current, seen);
    try {
      if (position === steps.length && current === exactSchema) return current;
      if (
        current instanceof z.ZodOptional ||
        current instanceof z.ZodNullable ||
        current instanceof z.ZodDefault ||
        current instanceof z.ZodPrefault ||
        current instanceof z.ZodCatch ||
        current instanceof z.ZodReadonly ||
        current instanceof z.ZodNonOptional ||
        current instanceof z.ZodLazy
      ) {
        const inner = current.unwrap();
        return inner instanceof z.ZodType ? walk(inner, position) : null;
      }
      if (
        current instanceof z.ZodPipe &&
        current.out instanceof z.ZodType &&
        !(current.out instanceof z.ZodTransform)
      )
        return walk(current.out, position);
      if (current instanceof z.ZodUnion) {
        const branches = current.options.filter(
          (branch) =>
            !(branch instanceof z.ZodNull) &&
            !(branch instanceof z.ZodUndefined),
        );
        const leaves = branches.map((branch) =>
          branch instanceof z.ZodType ? walk(branch, position) : null,
        );
        if (leaves.length === 0 || leaves.some((leaf) => leaf === null))
          return null;
        const inhabited = leaves.filter(
          (leaf) => !(leaf instanceof z.ZodNever),
        );
        const first = inhabited[0];
        if (!first) return null;
        return inhabited.every((leaf) => agrees(leaf, first)) ? first : null;
      }
      if (position === steps.length) return current;
      const step = steps[position];
      if (step === null || typeof step === "number") {
        if (
          current instanceof z.ZodArray &&
          current.element instanceof z.ZodType
        )
          return walk(current.element, position + 1);
        if (current instanceof z.ZodTuple) {
          const children =
            typeof step === "number"
              ? [current._zod.def.items[step] ?? current._zod.def.rest]
              : [
                  ...current._zod.def.items,
                  ...(current._zod.def.rest ? [current._zod.def.rest] : []),
                ];
          if (children.length === 0) return z.never();
          const leaves = children.map((child) =>
            child instanceof z.ZodType ? walk(child, position + 1) : null,
          );
          const first = leaves[0];
          return first && leaves.every((leaf) => agrees(leaf, first))
            ? first
            : null;
        }
        return null;
      }
      if (step === undefined || !(current instanceof z.ZodObject)) return null;
      const child: unknown = current.shape[step];
      return child instanceof z.ZodType ? walk(child, position + 1) : null;
    } finally {
      seen.delete(position);
    }
  };
  return walk(schema, 0);
}

const valuePath = (
  field: EntityField,
  schema: z.ZodType,
  surface: Surface,
): string | null => {
  if (
    surface === "list" &&
    field.display.standard === "image" &&
    schemaAtReadPath(schema, "displayImages")
  )
    return "displayImages";
  const rendered =
    surface === "list"
      ? field.display.labelPath
      : (field.display.itemsPath ?? field.display.detailLabelPath);
  if (rendered && field.reference === null)
    return schemaAtReadPath(schema, rendered) ? rendered : null;
  const readable = (path: string) => {
    const leaf = schemaAtReadPath(schema, path);
    if (leaf === null) return false;
    if (field.reference === null || field.kind === "number") return true;
    if (
      field.reference.multiple &&
      !(leaf instanceof z.ZodArray || leaf instanceof z.ZodTuple) &&
      !path.includes("[]")
    )
      return false;
    const itemPath =
      field.reference.multiple &&
      (leaf instanceof z.ZodArray || leaf instanceof z.ZodTuple)
        ? `${path}[]`
        : path;
    const item = itemPath === path ? leaf : schemaAtReadPath(schema, itemPath);
    return (
      item?._zod.def.type === "string" ||
      schemaAtReadPath(schema, `${itemPath}.id`)?._zod.def.type === "string"
    );
  };
  if (field.display.readPath !== null)
    return readable(field.display.readPath) ? field.display.readPath : null;
  if (field.readKey !== null && readable(field.readKey)) return field.readKey;
  if (field.reference !== null) {
    const nested = field.key.replace(/Ids?$/u, "");
    if (
      schemaAtReadPath(
        schema,
        `${nested}${field.reference.multiple ? "[]" : ""}.id`,
      )?._zod.def.type === "string"
    )
      return nested;
  }
  return null;
};

const labelPathAvailable = (root: z.ZodType, path: string): boolean => {
  const leaf = schemaAtReadPath(root, path);
  return (
    leaf?._zod.def.type === "string" ||
    (leaf instanceof z.ZodArray &&
      schemaAtReadPath(root, `${path}[]`)?._zod.def.type === "string")
  );
};

/** A renderer's minimum input projection must exist with compatible output types on every branch. */
function rendererInputAvailable(
  root: z.ZodType,
  path: string,
  expected: z.ZodType,
): boolean {
  const actual = schemaAtReadPath(root, path);
  const wanted = schemaAtReadPath(z.object({ value: expected }), "value");
  if (actual === null || wanted === null) return false;
  if (actual instanceof z.ZodNever) return true;
  if (
    schemaAtReadPath(root, path, expected) === expected ||
    (actual === wanted && schemaAtReadPath(root, path, wanted) === wanted)
  )
    return true;
  if (wanted instanceof z.ZodObject)
    return (
      actual instanceof z.ZodObject &&
      Object.entries(wanted.shape).every(
        ([key, schema]) =>
          schema instanceof z.ZodType &&
          rendererInputAvailable(root, `${path}.${key}`, schema),
      )
    );
  if (wanted instanceof z.ZodArray && wanted.element instanceof z.ZodType)
    return (
      (actual instanceof z.ZodArray || actual instanceof z.ZodTuple) &&
      rendererInputAvailable(root, `${path}[]`, wanted.element)
    );
  if (wanted instanceof z.ZodString && actual instanceof z.ZodEnum)
    return actual.options.every((value) => typeof value === "string");
  return actual._zod.def.type === wanted._zod.def.type;
}

const genericValueAvailable = (
  field: EntityField,
  schema: z.ZodType,
  path: string,
  surface: Surface,
): boolean => {
  const leaf = schemaAtReadPath(schema, path);
  if (leaf === null) return false;
  const label =
    surface === "list"
      ? field.display.labelPath
      : field.display.detailLabelPath;
  if (label) return labelPathAvailable(schema, label);
  if (surface === "detail" && field.display.itemsPath)
    return rendererInputAvailable(
      schema,
      field.display.itemsPath,
      displayItems,
    );
  if (field.reference !== null && field.kind !== "number") return true;
  if (surface === "list" && field.display.standard === "image")
    return leaf instanceof z.ZodArray;
  const type = leaf._zod.def.type;
  if (field.display.readPath !== null)
    return [
      "string",
      "number",
      "boolean",
      "date",
      "object",
      "array",
      "tuple",
      "union",
      "record",
      "enum",
      "literal",
    ].includes(type);
  switch (field.kind) {
    case "number":
      return type === "number";
    case "boolean":
      return type === "boolean";
    case "date":
    case "timestamp":
      return type === "string" || type === "date";
    case "identifier":
      return type === "string" || type === "number";
    case "text":
    case "enum":
      return (
        type === "string" ||
        type === "enum" ||
        (leaf instanceof z.ZodLiteral &&
          [...leaf.values].every((value) => typeof value === "string"))
      );
    case "text-array":
      return leaf instanceof z.ZodArray;
    case "dateRange":
      return type === "object";
    case "json":
      return [
        "object",
        "array",
        "tuple",
        "union",
        "record",
        "string",
        "number",
        "boolean",
        "enum",
        "literal",
      ].includes(type);
    default: {
      const exhaustive: never = field.kind;
      return exhaustive;
    }
  }
};

const coverage = (
  surface: Surface | "control",
  id: string,
  context: string,
) => {
  try {
    requireNativeCoverage(surface, id);
  } catch (error) {
    throw new EntityDeclarationError(
      `${context}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
};

/**
 * Declared display facts pass through, so a new key needs no compiler edit.
 * Roster inputs are consumed here, and rarely set keys are left out when unset
 * because the model ships in the budgeted Worker bundle.
 */
export const compiledFieldDisplay = (
  {
    optionRole: _optionRole,
    optionColor: _optionColor,
    optionGlyph: _optionGlyph,
    detailLabelPath,
    itemsPath,
    columnGroup,
    columnBar,
    summary,
    ...declared
  }: EntityFieldModelMetadata["fields"][number]["display"],
  resolved: Pick<
    EntityField["display"],
    "detailOrder" | "listOrder" | "valueOptions"
  > &
    Partial<EntityField["display"]>,
): EntityField["display"] => ({
  ...declared,
  list: false,
  detail: false,
  detailLabelPath: detailLabelPath ?? undefined,
  itemsPath: itemsPath ?? undefined,
  columnGroup: columnGroup ?? undefined,
  columnBar: columnBar || undefined,
  summary: summary ?? undefined,
  ...resolved,
});

const fieldReadAvailability = (
  field: EntityField,
  schema: z.ZodType,
  surface: Surface,
): { available: boolean; missingInput: string | undefined } => {
  const renderer = field.display.renderer?.[surface];
  const inputs = renderer ? rendererReadInputs(surface, renderer) : null;
  if (inputs) {
    const missingInput = inputs.find(
      (input) => !rendererInputAvailable(schema, input.path, input.schema),
    )?.path;
    return { available: missingInput === undefined, missingInput };
  }
  // `z.json()` resolves to no single type, and the `json` renderer prints any, so presence is enough.
  if (surface === "detail" && renderer === "json")
    return {
      available:
        schema instanceof z.ZodObject &&
        Object.hasOwn(schema.shape, field.readKey ?? field.key),
      missingInput: undefined,
    };
  const path = valuePath(field, schema, surface);
  return {
    available:
      path !== null && genericValueAvailable(field, schema, path, surface),
    missingInput: undefined,
  };
};

export function resolveFieldDisplay(
  field: EntityField,
  raw: { list?: boolean; detail?: boolean },
  schemas: RawReadSchemas,
  context: string,
  companion = false,
): EntityField {
  if (field.control?.renderer)
    coverage("control", field.control.renderer, context);
  const resolve = (surface: Surface) => {
    const schema = schemas[surface];
    const renderer = field.display.renderer?.[surface];
    if (renderer) coverage(surface, renderer, context);
    const labels =
      surface === "detail"
        ? field.display.itemsPath
          ? null
          : (field.display.detailLabelPath ??
            (field.reference !== null ? field.display.labelPath : null))
        : field.display.labelPath;
    const items = surface === "detail" ? field.display.itemsPath : null;
    const { available, missingInput } = fieldReadAvailability(
      field,
      schema,
      surface,
    );
    const explicit = raw[surface];
    if (explicit !== false) {
      for (const [name, target] of [
        ["labelPath", labels],
        ["itemsPath", items],
      ] as const) {
        if (
          target &&
          (name === "itemsPath"
            ? !rendererInputAvailable(schema, target, displayItems)
            : !labelPathAvailable(schema, target))
        )
          throw new EntityDeclarationError(
            `${context}.${field.key}.${surface}.${name} ${JSON.stringify(target)} is unavailable in the actual ${surface} schema.`,
          );
      }
    }

    if ((explicit === true || (renderer && explicit !== false)) && !available)
      throw new EntityDeclarationError(
        `${context}.${field.key}.${surface} unavailable: path ${JSON.stringify(field.display.readPath ?? field.readKey ?? field.key)} or renderer input ${JSON.stringify(missingInput)} is absent or unsupported in the actual ${surface} schema.`,
      );
    const defaultEnabled = available && !companion;
    if (explicit !== undefined && explicit === defaultEnabled)
      throw new EntityDeclarationError(
        `${context}.${field.key}.${surface} override is redundant with schema eligibility (${defaultEnabled}).`,
      );
    const enabled = explicit ?? defaultEnabled;
    if (
      enabled &&
      field.reference !== null &&
      !field.reference.multiple &&
      !field.display.detailLabelPath &&
      !items
    ) {
      const stem = field.key.replace(/Ids?$/u, "");
      const alias = [`${stem}Label`, `${stem}DisplayLabel`].find((path) =>
        labelPathAvailable(schema, path),
      );
      if (
        alias &&
        !labelPathAvailable(schema, `${stem}Name`) &&
        !labelPathAvailable(schema, `${stem}.name`) &&
        field.display.labelPath === null
      )
        throw new EntityDeclarationError(
          `${context}.${field.key}.${surface} must declare display.labelPath for custom reference label ${alias}.`,
        );
    }
    return enabled;
  };
  const list = resolve("list");
  const detail = resolve("detail");
  const renderer = field.display.renderer?.list;
  const readFields = [
    ...new Set([
      ...(field.display.readFields ?? []),
      ...(rendererReadInputs("list", renderer ?? "") ?? []).flatMap((input) => {
        const root = input.path.split(".")[0]?.split("[")[0];
        return root ? [root] : [];
      }),
    ]),
  ];
  return {
    ...field,
    display: {
      ...field.display,
      list,
      detail,
      ...(readFields.length ? { readFields } : {}),
    },
  };
}

const readableFields = (
  fieldModel: EntityFieldModel,
  schema: z.ZodType,
  surface: Surface,
) =>
  new Map(
    fieldModel.fields
      .filter(
        (field) => fieldReadAvailability(field, schema, surface).available,
      )
      .map((field) => [field.key, field]),
  );

type FieldLookup = Readonly<{
  read: (key: string, where: string) => EntityField;
  edit: (key: string, where: string) => EntityField;
  readable: ReadonlyMap<string, EntityField>;
  context: string;
}>;

const fieldLookup = (
  fieldModel: EntityFieldModel,
  context: string,
  schema: z.ZodType,
  surface: Surface = "detail",
): FieldLookup => {
  const byKey = readableFields(fieldModel, schema, surface);
  return {
    context,
    readable: byKey,
    read: (key, where) => {
      const field = byKey.get(key);
      if (field === undefined)
        throw new EntityDeclarationError(
          `${context}.${where} names ${key}, which is not a readable field.`,
        );
      return field;
    },
    edit: (key, where) => {
      const field = fieldModel.fields.find(
        (candidate) => candidate.key === key,
      );
      if (
        field === undefined ||
        (field.validation.create === null && field.validation.update === null)
      )
        throw new EntityDeclarationError(
          `${context}.${where} names ${key}, which is not an editable field.`,
        );
      return field;
    },
  };
};

/** A json read shaped `{ locationId, … }` (Product's primary placement). */
const isPlacementField = (field: EntityFieldModel["fields"][number]) => {
  if (field.kind !== "json") return false;
  let read: unknown = field.validation.read;
  while (read instanceof z.ZodNullable || read instanceof z.ZodOptional)
    read = read.unwrap();
  return read instanceof z.ZodObject && "locationId" in read.shape;
};

const RAIL_FORMATS = new Set([
  "currency",
  "signedCurrency",
  "amount",
  "count",
  "bytes",
  "plainDate",
  "timestamp",
]);
const isRailValue = (field: EntityField) =>
  field.kind === "number" ||
  field.kind === "date" ||
  field.kind === "timestamp" ||
  field.kind === "dateRange" ||
  RAIL_FORMATS.has(field.display.format ?? "") ||
  // A server-worded figure (a meal's estimated cost) reads as one value.
  (field.kind === "json" && field.display.labelPath !== null);

const checkHero = (
  hero: EntityPresentation["detail"]["hero"],
  lookup: FieldLookup,
  quick: Readonly<{
    detail: readonly string[];
    list: readonly string[];
    listActions: readonly string[];
  }>,
) => {
  // A quick action promotes a declared verb to a leading button; it never adds one.
  for (const [where, verbs, declared] of [
    ["detail.quickActions", quick.detail, hero.actions],
    ["list.quickActions", quick.list, quick.listActions],
  ] as const) {
    if (new Set(verbs).size !== verbs.length)
      throw new EntityDeclarationError(
        `${lookup.context}.${where} repeats a verb.`,
      );
    for (const verb of verbs)
      if (!declared.includes(verb))
        throw new EntityDeclarationError(
          `${lookup.context}.${where} names ${verb}, which is not in ${where === "detail.quickActions" ? "detail.hero.extraActions" : "list.extraActions"}.`,
        );
  }
  if (hero.chip !== null) {
    const field = lookup.read(hero.chip, "detail.hero.chip");
    if (field.kind !== "enum" && field.kind !== "boolean")
      throw new EntityDeclarationError(
        `${lookup.context}.detail.hero.chip ${hero.chip} must be an enum or boolean field.`,
      );
  }
  if (hero.breadcrumb !== null) {
    const field = lookup.read(hero.breadcrumb, "detail.hero.breadcrumb");
    if (field.reference === null && !isPlacementField(field))
      throw new EntityDeclarationError(
        `${lookup.context}.detail.hero.breadcrumb ${hero.breadcrumb} must be a reference field or a placement object with a locationId.`,
      );
  }
  if (hero.when !== null) {
    const field = lookup.read(hero.when.field, "detail.hero.when");
    if (field.kind !== "date" && field.kind !== "timestamp")
      throw new EntityDeclarationError(
        `${lookup.context}.detail.hero.when ${hero.when.field} must be a date or timestamp field.`,
      );
  }
};

/**
 * What the page header shows, so no section repeats it: identity, state,
 * breadcrumb, date, lines and AI summary. A logo or cover is the header image.
 */
const headerDraws = (
  presentation: EntityPresentation,
  images: PresentationFacts["capabilities"]["images"],
): OutputKey[] => {
  const { detail, state, progress, kind } = presentation;
  const fields = [
    presentation.titleField,
    presentation.recordEmojiField,
    detail.hero.chip,
    detail.hero.breadcrumb,
    detail.hero.when?.field,
    kind?.field,
    state?.field,
    state?.reason,
    state?.wait,
    state?.stalled,
    progress?.field,
    progress?.note,
    ...detail.lines.map((line) => line.field),
    detail.aiSummary,
  ];
  return [
    ...new Set(fields.flatMap((key) => (key ? [`field:${key}` as const] : []))),
    ...(images.storage === "logo" || images.storage === "cover"
      ? (["photos"] as const)
      : []),
  ];
};

/** What one entity can check about its sections; ownership waits for the graph. */
const checkPageSections = (
  sections: readonly DeclaredSection[],
  relations: EntityDeclarationMetadata["relations"],
  lookup: FieldLookup,
) => {
  const refuse = (id: string, message: string): never => {
    throw new EntityDeclarationError(
      `${lookup.context}.sections[${id}] ${message}`,
    );
  };
  for (const section of sections) {
    const fields =
      section.kind === "relation"
        ? section.contextFields
        : section.kind === "facts" && section.fields !== "stored-updates"
          ? section.fields
          : [];
    for (const key of fields) {
      const field = lookup.read(key, `sections[${section.id}]`);
      if (!field.display.detail)
        refuse(
          section.id,
          `names ${key}, which is not a display.detail field.`,
        );
    }
    if (section.kind === "relation" && section.derived)
      refuse(section.id, "sets derived, which only the generator may set.");
    if (
      section.kind === "relation" &&
      relations.find(({ key }) => key === section.relation)?.cardinality !==
        "many"
    )
      refuse(
        section.id,
        `relation ${section.relation} is not a many-cardinality relation.`,
      );
    if (
      (section.kind === "report" || section.kind === "custom") &&
      section.explains !== null &&
      lookup.read(section.explains, `sections[${section.id}].explains`)
        .explanation === null
    )
      refuse(
        section.id,
        `explains ${section.explains}, which has no explanation.`,
      );
  }
};

/** The header's `lines` and `aiSummary` name readable fields, once each. */
const checkDetailLayout = (
  detail: EntityPresentation["detail"],
  lookup: FieldLookup,
): void => {
  const { context } = lookup;
  const placed = new Set<string>();
  const place = (key: string, where: string) => {
    lookup.read(key, where);
    if (placed.has(key))
      throw new EntityDeclarationError(
        `${context}.${where} repeats ${key}, already in the detail header.`,
      );
    placed.add(key);
  };
  for (const line of detail.lines) place(line.field, "detail.lines");
  if (detail.aiSummary !== null) place(detail.aiSummary, "detail.aiSummary");
};

/** A field's option roster: its select options, else its display options. */
const optionRoster = (field: EntityField) =>
  field.control?.options ?? field.display.valueOptions ?? null;

/**
 * `presentation.state`, `progress` and `kind` name fields both the list row
 * and the detail record read. State and kind fields carry an option roster;
 * `stalled` is a boolean; the finished window names its date and its length
 * together.
 */
const checkRecordState = (
  presentation: EntityPresentation,
  lookups: readonly FieldLookup[],
): void => {
  const read = (key: string, where: string) =>
    lookups.map((lookup) => lookup.read(key, where))[0]!;
  const context = lookups[0]!.context;
  const rostered = (key: string, where: string) => {
    if (!optionRoster(read(key, where))?.length)
      throw new EntityDeclarationError(
        `${context}.${where} ${key} must declare an option roster.`,
      );
  };
  const { state, progress, kind } = presentation;
  if (state !== null) {
    rostered(state.field, "state.field");
    if (state.reason !== undefined) read(state.reason, "state.reason");
    if (state.wait !== undefined) read(state.wait, "state.wait");
    if (
      state.stalled !== undefined &&
      read(state.stalled, "state.stalled").kind !== "boolean"
    )
      throw new EntityDeclarationError(
        `${context}.state.stalled ${state.stalled} must be a boolean field.`,
      );
    if ((state.recentBy === undefined) !== (state.recentDays === undefined))
      throw new EntityDeclarationError(
        `${context}.state.recentBy and state.recentDays are declared together.`,
      );
    if (state.recentBy !== undefined) {
      const field = read(state.recentBy, "state.recentBy");
      if (field.kind !== "date" && field.kind !== "timestamp")
        throw new EntityDeclarationError(
          `${context}.state.recentBy ${state.recentBy} must be a date or timestamp field.`,
        );
    }
  }
  if (progress !== null) {
    read(progress.field, "progress.field");
    if (progress.note !== undefined) read(progress.note, "progress.note");
  }
  if (kind !== null) rostered(kind.field, "kind.field");
};

/**
 * The generic list verbs an entity's capabilities imply. Workflow-owned
 * deletes and merges and read-only kernels get none: their verbs live with the
 * workflow that owns them.
 */
const derivedListActions = (
  capabilities: EntityDeclarationMetadata["capabilities"],
  hasBulkUpdate: boolean,
): string[] => {
  if (capabilities.lifecycle === "readOnly") return [];
  return [
    ...(hasBulkUpdate ? ["bulkEdit"] : []),
    ...(capabilities.merge && capabilities.operationOwners.merge === "kernel"
      ? ["merge"]
      : []),
    ...(capabilities.delete !== null &&
    capabilities.operationOwners.delete === "kernel"
      ? ["delete"]
      : []),
  ];
};

const checkList = (
  list: EntityPresentation["list"],
  capabilities: EntityDeclarationMetadata["capabilities"],
  timelineSection: boolean,
  lookup: FieldLookup,
  hierarchy: EntityFieldModel["hierarchy"],
) => {
  const { context } = lookup;
  const viewIds = new Set<string>();
  for (const view of list.views) {
    const id = listViewId(view);
    if (viewIds.has(id))
      throw new EntityDeclarationError(
        `${context}.list.views repeats the view ${id}.`,
      );
    viewIds.add(id);
  }
  for (const key of list.shelf?.subtitle ?? [])
    lookup.read(key, "list.shelf.subtitle");
  if (list.tree !== null) {
    if (hierarchy === null)
      throw new EntityDeclarationError(
        `${lookup.context}.list.tree requires model.hierarchy.`,
      );
    const parent = lookup.read(hierarchy.parentField, "model.hierarchy");
    if (parent.readKey === null)
      throw new EntityDeclarationError(
        `${lookup.context}.list.tree nests by model.hierarchy.parentField ${hierarchy.parentField}, which must be readable.`,
      );
    if (!list.tree.toggle && !list.tree.defaultNested)
      throw new EntityDeclarationError(
        `${lookup.context}.list.tree.defaultNested false without toggle never nests.`,
      );
    const batch = list.tree.batch;
    if (batch !== null) {
      if (!optionRoster(lookup.read(batch.by, "list.tree.batch.by"))?.length)
        throw new EntityDeclarationError(
          `${lookup.context}.list.tree.batch.by ${batch.by} must declare an option roster.`,
        );
      for (const filter of batch.when)
        lookup.read(filter.id, "list.tree.batch.when");
    }
  }
  if (
    (timelineSection || viewIds.has("timeline")) &&
    capabilities.timeline === null
  )
    throw new EntityDeclarationError(
      `${context} declares a timeline section or view without capabilities.timeline.`,
    );
  if (list.timeline !== null) {
    if (capabilities.timeline === null)
      throw new EntityDeclarationError(
        `${context}.list.timeline needs capabilities.timeline.`,
      );
    checkListTimeline(list.timeline, lookup);
  }
};

const checkListTimeline = (
  timeline: NonNullable<EntityPresentation["list"]["timeline"]>,
  lookup: FieldLookup,
) => {
  const dateKey = (key: string, where: string) => {
    const [root, endpoint, extra] = key.split(".");
    const field = lookup.read(root ?? key, where);
    if (
      field.kind === "dateRange" &&
      extra === undefined &&
      (endpoint === "start" || endpoint === "end")
    )
      return;
    if (
      endpoint !== undefined ||
      (field.kind !== "date" && field.kind !== "timestamp")
    )
      throw new EntityDeclarationError(
        `${lookup.context}.${where} ${key} must be a date or timestamp field.`,
      );
  };
  for (const key of timeline.fields) dateKey(key, "list.timeline.fields");
  const lifecycle = timeline.lifecycle;
  if (lifecycle === null) return;
  for (const key of lifecycle.start)
    dateKey(key, "list.timeline.lifecycle.start");
  for (const key of lifecycle.milestones)
    dateKey(key, "list.timeline.lifecycle.milestones");
  if (lifecycle.end !== null)
    dateKey(lifecycle.end, "list.timeline.lifecycle.end");
};

/**
 * Field keys the editors' image block owns on both platforms (web
 * `entity-edit-dialog-content.tsx`, native `EntityEditorSheet.imageKeys` +
 * `GenericEntityEditModel`): never drawn as field controls, so never placed
 * in a declared edit section.
 */
const IMAGE_BLOCK_FIELD_KEYS = new Set<string>([
  ...IMAGE_FIELD_KEYS,
  "pendingImagePurposes",
]);

/**
 * The editor's sections, complete: each controlled field of the payload
 * rosters and edit intents appears exactly once, so the web and native
 * editors render the same groups without a fallback of their own. Fields no
 * declared section names form the untitled `main` section, which leads unless
 * a bare `{ id: "main" }` entry places it.
 */
const compileEditSections = (
  sections: EntityPresentation["edit"]["sections"],
  fieldModel: EntityFieldModel,
  lookup: FieldLookup,
): CompiledEditSection[] => {
  const ids = sections.map((section) => section.id);
  const repeated = ids.find((id, index) => ids.indexOf(id) !== index);
  if (repeated !== undefined)
    throw new EntityDeclarationError(
      `${lookup.context}.edit.sections declare ${repeated} twice.`,
    );
  const placed = new Map<string, string>();
  for (const section of sections) {
    if (section.fields === null) continue;
    for (const key of section.fields) {
      lookup.edit(key, `edit.sections[${section.id}]`);
      const previous = placed.get(key);
      if (previous !== undefined)
        throw new EntityDeclarationError(
          `${lookup.context}.edit.sections place ${key} twice (${previous}, ${section.id}).`,
        );
      placed.set(key, section.id);
    }
  }
  const rostered = new Set([
    ...fieldModel.create,
    ...fieldModel.update,
    ...Object.values(fieldModel.intents?.fields ?? {}).flat(),
  ]);
  const main: CompiledEditSection = {
    id: "main",
    title: null,
    fields: fieldModel.fields
      .filter(
        (field) =>
          field.control !== null &&
          rostered.has(field.key) &&
          !IMAGE_BLOCK_FIELD_KEYS.has(field.key) &&
          !placed.has(field.key),
      )
      .map((field) => field.key),
  };
  const declared = sections.some((section) => section.id === "main")
    ? sections
    : [{ id: "main", title: null, fields: null }, ...sections];
  return declared
    .map((section) =>
      section.fields === null
        ? main
        : {
            id: section.id,
            title: section.title,
            fields: section.fields,
          },
    )
    .filter((section) => section.fields.length > 0);
};

const checkEdit = (edit: EntityPresentation["edit"], lookup: FieldLookup) => {
  for (const [index, rule] of edit.hiddenWhen.entries()) {
    const where = `edit.hiddenWhen[${index}]`;
    lookup.read(rule.field, where);
    for (const key of rule.fields) lookup.edit(key, where);
  }
};

function checkRecordEmoji(
  presentation: EntityPresentation,
  facts: PresentationFacts,
  lookup: FieldLookup,
  context: string,
) {
  const emojiField = presentation.recordEmojiField;
  if (emojiField) {
    const field = lookup.edit(emojiField, "recordEmojiField");
    if (
      !facts.hasUpdate ||
      field.kind !== "text" ||
      !field.nullable ||
      field.validation.update === null
    )
      throw new EntityDeclarationError(
        `${context}.recordEmojiField requires a nullable, editable text field on a mutable entity.`,
      );
    lookup.read(emojiField, "recordEmojiField");
  }
}

/** The fallback mark reads one value and maps it through declared option glyphs. */
function compileRecordGlyph(
  presentation: EntityPresentation,
  lookup: FieldLookup,
  context: string,
): CompiledRecordGlyph | null {
  const declared = presentation.recordGlyph;
  if (!declared) return null;
  lookup.read(declared.field, "recordGlyph.field");
  const options = lookup.edit(declared.options, "recordGlyph.options");
  const glyphs = Object.fromEntries(
    (options.control?.options ?? []).flatMap((option) =>
      option.glyph ? [[option.value, option.glyph] as const] : [],
    ),
  );
  if (options.kind !== "enum" || Object.keys(glyphs).length === 0)
    throw new EntityDeclarationError(
      `${context}.recordGlyph.options must name an enum field whose options declare glyphs.`,
    );
  return { field: declared.field, glyphs };
}

/**
 * Resolve the presentation defaults that depend on other declaration facts
 * and check every key it names against the field model, the relations and
 * the capabilities. Cross-entity facts (a relation section's descriptor on
 * the target) are checked by `validateRelationSections` once every entity is
 * compiled.
 */
const compileListTriageStrip = (
  triageStrip: { field: string; secondaryField?: string } | null | undefined,
): { field: string; secondaryField: string | null } | null =>
  triageStrip === undefined || triageStrip === null
    ? null
    : {
        field: triageStrip.field,
        secondaryField: triageStrip.secondaryField ?? null,
      };

const compileListTree = <T extends object>(
  tree: T | null,
  parentField: string | null,
) => (tree === null || parentField === null ? null : { parentField, ...tree });

export const compilePresentation = (
  presentation: EntityPresentation,
  facts: PresentationFacts,
  context: string,
): CompiledPresentation => {
  const { fieldModel, capabilities, ports } = facts;
  const lookup = fieldLookup(fieldModel, context, facts.readSchemas.detail);
  const listLookup = fieldLookup(
    fieldModel,
    context,
    facts.readSchemas.list,
    "list",
  );
  const { detail, list } = presentation;
  checkRecordEmoji(presentation, facts, lookup, context);
  if (presentation.recordIconEntityField) {
    const field = lookup.read(
      presentation.recordIconEntityField,
      "recordIconEntityField",
    );
    if (field.kind !== "text")
      throw new EntityDeclarationError(
        `${context}.recordIconEntityField requires a readable text field.`,
      );
  }
  if (presentation.recordQualifierField) {
    const field = listLookup.read(
      presentation.recordQualifierField,
      "recordQualifierField",
    );
    if (field.kind !== "text")
      throw new EntityDeclarationError(
        `${context}.recordQualifierField requires a readable text list field.`,
      );
  }
  const edit = {
    ...presentation.edit,
    sections: compileEditSections(
      presentation.edit.sections,
      fieldModel,
      lookup,
    ),
  };
  checkHero(detail.hero, lookup, {
    detail: detail.quickActions,
    list: list.quickActions,
    listActions: list.actions,
  });
  // The action bar holds at most four tiles: quick actions first, then quick fields.
  if (new Set(detail.quickFields).size !== detail.quickFields.length)
    throw new EntityDeclarationError(
      `${lookup.context}.detail.quickFields repeats a field.`,
    );
  if (detail.quickActions.length + detail.quickFields.length > 4)
    throw new EntityDeclarationError(
      `${lookup.context}.detail quickActions and quickFields exceed the four action-bar tiles.`,
    );
  for (const key of detail.quickFields) {
    const field = lookup.edit(key, "detail.quickFields");
    if (field.validation.update === null)
      throw new EntityDeclarationError(
        `${lookup.context}.detail.quickFields ${key} is not updatable.`,
      );
  }
  const railFields = new Set<string>();
  for (const item of list.rail) {
    const field = listLookup.read(item.field, "list.rail");
    if (railFields.has(item.field))
      throw new EntityDeclarationError(
        `${lookup.context}.list.rail repeats ${item.field}.`,
      );
    railFields.add(item.field);
    // A rail column aligns figures down the list: quantities, money and dates.
    if (!isRailValue(field))
      throw new EntityDeclarationError(
        `${lookup.context}.list.rail ${item.field} must be a number, money, amount or date field.`,
      );
    // `total: "sum"` joins the grouped metric roster, which checks additivity.
    if (item.total && field.kind !== "number")
      throw new EntityDeclarationError(
        `${lookup.context}.list.rail total requires a numeric field.`,
      );
    if (item.sub) listLookup.read(item.sub, "list.rail.sub");
  }
  for (const verb of [
    list.rowCommand,
    ...(list.swipe
      ? [...(list.swipe.leading ?? []), ...(list.swipe.trailing ?? [])]
      : []),
  ]) {
    if (verb !== null && !list.actions.includes(verb))
      throw new EntityDeclarationError(
        `${lookup.context}.list action ${verb} is not in list.extraActions.`,
      );
  }
  const readable = lookup.readable;
  const listReadable = listLookup.readable;
  const preview = fieldModel.fields
    .filter((field) => field.display.preview)
    .map((field) => {
      // The card renders one compact value per fact; a json blob has none.
      if (
        (!readable.has(field.key) && !listReadable.has(field.key)) ||
        field.kind === "json"
      )
        throw new EntityDeclarationError(
          `${context}: display.preview field "${field.key}" must be a readable, non-json field.`,
        );
      return field.key;
    });
  if (
    new Set(presentation.searchFacts).size !== presentation.searchFacts.length
  )
    throw new EntityDeclarationError(
      `${context}.searchFacts must not repeat fields.`,
    );
  for (const key of presentation.searchFacts) {
    const field = listReadable.get(key);
    if (!field || (field.kind === "json" && field.display.format === null))
      throw new EntityDeclarationError(
        `${context}.searchFacts: "${key}" must be a readable list field.`,
      );
  }
  checkRecordState(presentation, [listLookup, lookup]);
  checkDetailLayout(detail, lookup);
  const {
    sections: pageSections,
    sameOutput,
    leftOut,
    ...shared
  } = presentation;
  checkPageSections(pageSections, facts.relations, lookup);
  const timelineSection = pageSections.some(({ kind }) => kind === "timeline");
  checkList(
    list,
    capabilities,
    timelineSection,
    listLookup,
    fieldModel.hierarchy,
  );
  if ((capabilities.timeline === "custom") !== (ports.timeline !== null))
    throw new EntityDeclarationError(
      `${context}.capabilities.timeline "custom" and extensions.ports.timeline must be declared together.`,
    );
  checkEdit(presentation.edit, lookup);
  const mobileSubtitle = fieldModel.fields
    .filter(
      (field) =>
        field.display.mobile?.slot === "subtitle" && field.readKey !== null,
    )
    .sort(
      (left, right) =>
        (left.display.mobile?.priority ?? Number.MAX_SAFE_INTEGER) -
        (right.display.mobile?.priority ?? Number.MAX_SAFE_INTEGER),
    )
    .map((field) => field.key);
  const shelfSubtitle = list.shelf?.subtitle ?? mobileSubtitle;
  const shown = fieldModel.fields.filter(
    (field) => field.display.detail && readable.has(field.key),
  );
  return {
    ...shared,
    page: null,
    pageSections,
    pageFacts: {
      sameOutput,
      leftOut,
      headerDraws: headerDraws(presentation, capabilities.images),
      detailFields: shown
        .filter((field) => !field.display.listHidden)
        .map((field) => field.key),
      readableFields: new Set(readable.keys()),
      storedUpdates: shown
        .filter(
          (field) =>
            field.validation.update !== null &&
            fieldModel.storage.some(({ key }) => key === field.key),
        )
        .map((field) => field.key),
    },
    icons: { emoji: entityEmoji(facts.entityKey) },
    recordGlyph: compileRecordGlyph(presentation, lookup, context),
    edit,
    detail: {
      hero: {
        ...detail.hero,
        images: capabilities.images.storage === "gallery",
        actions: [
          ...new Set([
            ...(facts.hasUpdate ? ["edit"] : []),
            ...(capabilities.lifecycle !== "readOnly" &&
            capabilities.delete !== null &&
            capabilities.operationOwners.delete === "kernel"
              ? ["delete"]
              : []),
            ...detail.hero.actions,
          ]),
        ],
      },
      quickActions: detail.quickActions,
      quickFields: detail.quickFields,
      heroMedia: detail.heroMedia,
      activityRelations: detail.activityRelations,
      lines: detail.lines,
      aiSummary: detail.aiSummary,
      preview,
      omitRelations: detail.omitRelations,
      relationFilterOverrides: detail.relationFilterOverrides,
    },
    list: {
      // Cards are a universal alternate renderer. Stored images improve the
      // card, but their absence resolves through the entity icon fallback.
      views: [
        ...(list.views.includes("shelf")
          ? list.views
          : [...list.views, "shelf" as const]),
        ...(capabilities.timeline !== null && !list.views.includes("timeline")
          ? ["timeline" as const]
          : []),
      ],
      viewSwitcher: list.viewSwitcher,
      viewAliases: list.viewAliases,
      totals: list.totals,
      evidenceMetrics: list.evidenceMetrics,
      metrics: list.metrics,
      shelf: { subtitle: shelfSubtitle },
      titleSubtitle: list.titleSubtitle,
      defaultGroupBy: list.defaultGroupBy,
      triageStrip: compileListTriageStrip(list.triageStrip),
      initialFilter: list.initialFilter,
      savedViews: list.savedViews,
      primarySearch: list.primarySearch,
      tree: compileListTree(
        list.tree,
        fieldModel.hierarchy?.parentField ?? null,
      ),
      embeddedColumns: list.embeddedColumns,
      layoutRevision: list.layoutRevision,
      actions: [
        ...list.actions,
        ...derivedListActions(
          capabilities,
          facts.hasUpdate && fieldModel.bulk.length > 0,
        ),
      ],
      quickActions: list.quickActions,
      rail: list.rail,
      rowCommand: list.rowCommand,
      swipe: list.swipe,
      links: list.links,
      timeline: list.timeline,
    },
  };
};

type RelationSection = Extract<
  CompiledEntity["inspector"]["pageSections"][number],
  { kind: "relation" }
>;

const validateRelationPrefill = (
  entity: CompiledEntity,
  target: CompiledEntity,
  section: RelationSection,
  context: string,
) => {
  if (section.prefill === null) return;
  const prefillContext = `${context}.prefill`;
  const prefillField = target.fieldModel.fields.find(
    (candidate) => candidate.key === section.prefill?.field,
  );
  if (prefillField === undefined)
    throw new EntityDeclarationError(
      `${prefillContext}.field ${section.prefill.field} is not declared on ${target.key}.`,
    );
  if (prefillField.reference?.entity !== entity.key)
    throw new EntityDeclarationError(
      `${prefillContext}.field ${section.prefill.field} must reference ${entity.key}.`,
    );
  if (prefillField.validation.create === null)
    throw new EntityDeclarationError(
      `${prefillContext}.field ${section.prefill.field} is not writable on create.`,
    );
};

const validateRelationFilter = (
  entity: CompiledEntity,
  target: CompiledEntity,
  section: RelationSection,
  context: string,
) => {
  const descriptor = target.filterDescriptors.find(
    (candidate) => candidate.columnId === section.filter.descriptor,
  );
  if (descriptor === undefined)
    throw new EntityDeclarationError(
      `${context} filter descriptor ${section.filter.descriptor} does not exist on ${target.key}.`,
    );
  if (descriptor.kind !== "idMulti")
    throw new EntityDeclarationError(
      `${context} filter descriptor ${section.filter.descriptor} on ${target.key} must be an idMulti filter.`,
    );
  if (descriptor.brandRef?.entity !== entity.key)
    throw new EntityDeclarationError(
      `${context} filter descriptor ${section.filter.descriptor} on ${target.key} must reference ${entity.key} (brandRef).`,
    );
};

/** A relation table without its own sort opens on the target's declared default. */
const relationDefaultSort = (
  target: {
    key: string;
    fieldModel: {
      sort: Readonly<{ default: string; direction: "asc" | "desc" }> | null;
    };
  },
  context: string,
) => {
  const sort = target.fieldModel.sort;
  if (sort === null)
    throw new EntityDeclarationError(
      `${context}: ${target.key} declares no sort roster; declare the relation section's sort.`,
    );
  return { field: sort.default, direction: sort.direction };
};

const validateRelationColumns = (
  target: CompiledEntity,
  columns: readonly string[],
  context: string,
) => {
  const listColumns = new Set(
    target.fieldModel.fields
      .filter((field) => field.display.list)
      .map((field) => field.display.columnId ?? field.key),
  );
  const seen = new Set<string>();
  for (const column of columns) {
    if (!listColumns.has(column))
      throw new EntityDeclarationError(
        `${context} column ${column} is not a list column of ${target.key}.`,
      );
    if (seen.has(column))
      throw new EntityDeclarationError(`${context} repeats column ${column}.`);
    seen.add(column);
  }
};

const validateRelationPresentation = (
  target: CompiledEntity,
  section: RelationSection,
  context: string,
) => {
  validateRelationColumns(
    target,
    section.columns ?? section.plan?.columns ?? [],
    context,
  );
  if (section.sort !== null) {
    const sortable = new Set(target.fieldModel.sort?.fields ?? []);
    if (!sortable.has(section.sort.field))
      throw new EntityDeclarationError(
        `${context} sort field ${section.sort.field} is not in ${target.key}'s sort roster.`,
      );
  }
  if (
    section.groupBy != null &&
    !target.fieldModel.grouping.includes(section.groupBy)
  )
    throw new EntityDeclarationError(
      `${context} groupBy ${section.groupBy} is not one of ${target.key}'s model.grouping choices.`,
    );
};

/** The entity's curated views that pass through another record on every route. */
export const indirectConnectionViews = (entity: string): readonly string[] =>
  (
    Object.entries(curatedConnectionViews).find(
      ([key]) => key === entity,
    )?.[1] ?? []
  ).flatMap((view) =>
    view.routes.every((route) => route.length > 1) ? [view.key] : [],
  );

type ConnectionOutput = {
  id: string;
  kind: "chart" | "records";
  viewKey: string;
};
/** Counts and charts over a connection view, wherever the page shows them. */
const connectionOutputs = (entity: CompiledEntity) =>
  entity.inspector.pageSections.flatMap((section): ConnectionOutput[] => {
    if (section.kind === "chart")
      return [{ id: section.id, kind: "chart", viewKey: section.view }];
    if (section.kind !== "figures") return [];
    return section.figures.flatMap(({ show }): ConnectionOutput[] => {
      if (show.startsWith("chart:"))
        return [{ id: section.id, kind: "chart", viewKey: show.slice(6) }];
      if (show.startsWith("records:"))
        return [{ id: section.id, kind: "records", viewKey: show.slice(8) }];
      return show.startsWith("relation:")
        ? [{ id: section.id, kind: "records", viewKey: show }]
        : [];
    });
  });

/**
 * A relation section renders the target's list filtered against this record,
 * so the named descriptor must be an id filter on the target that points
 * back at this entity, and its columns must be target list columns.
 */
export const validateRelationSections = (
  entities: readonly CompiledEntity[],
) => {
  const byKey = new Map(entities.map((entity) => [entity.key, entity]));
  for (const entity of entities) {
    if (entity.inspector.list.embeddedColumns !== null) {
      validateRelationColumns(
        entity,
        entity.inspector.list.embeddedColumns,
        `${entity.key}.presentation.list.embeddedColumns`,
      );
    }
    for (const chart of connectionOutputs(entity)) {
      const routes = chart.viewKey.startsWith("relation:")
        ? [[chart.viewKey.slice(9)]]
        : Object.entries(curatedConnectionViews)
            .find(([key]) => key === entity.key)?.[1]
            .find((view) => view.key === chart.viewKey)?.routes;
      if (!routes?.length)
        throw new EntityDeclarationError(
          `${entity.key}.presentation.sections[${chart.id}] names an unknown connection view ${chart.viewKey}`,
        );
      for (const route of routes) {
        let target: CompiledEntity | undefined = entity;
        for (const key of route) {
          const relation: CompiledEntity["relations"][number] | undefined =
            target?.relations.find((candidate) => candidate.key === key);
          const provenance:
            | CompiledEntity["relations"][number]["provenance"]
            | undefined = relation?.provenance;
          target =
            relation &&
            (provenance?.kind === "local-path" ||
              (chart.kind === "records" && provenance?.kind === "query"))
              ? byKey.get(relation.target)
              : undefined;
        }
        if (!target || (chart.kind === "chart" && target.key !== "expense"))
          throw new EntityDeclarationError(
            `${entity.key}.presentation.sections[${chart.id}] must traverse local relations${chart.kind === "chart" ? " to Expense" : ""}`,
          );
      }
    }
    for (const entry of entity.inspector.detail.activityRelations) {
      const relation = entity.relations.find(
        (candidate) => candidate.key === entry.relation,
      );
      const target = relation && byKey.get(relation.target);
      const field = target?.fieldModel.fields.find(
        (candidate) => candidate.key === entry.dateField,
      );
      if (
        !relation ||
        relation.cardinality !== "many" ||
        relation.provenance.kind === "derived" ||
        !field ||
        !["date", "timestamp"].includes(field.kind) ||
        !target?.fieldModel.storage.some(
          (candidate) => candidate.key === entry.dateField,
        )
      ) {
        throw new EntityDeclarationError(
          `${entity.key}.detail.activityRelations requires a stored date on a traversable many relation: ${entry.relation}.${entry.dateField}`,
        );
      }
    }
    for (const section of entity.inspector.pageSections) {
      if (section.kind !== "relation") continue;
      const context = `${entity.key}.presentation.sections[${section.id}]`;
      const relation = entity.relations.find(
        (candidate) => candidate.key === section.relation,
      );
      if (relation === undefined)
        throw new EntityDeclarationError(
          `${context} names an undeclared relation ${section.relation}.`,
        );
      const target = byKey.get(relation.target);
      if (target === undefined)
        throw new EntityDeclarationError(
          `${context} relation target ${relation.target} is not a declared entity.`,
        );
      validateRelationPrefill(entity, target, section, context);
      validateRelationFilter(entity, target, section, context);
      validateRelationPresentation(target, section, context);
    }
  }
};

function validatedRelationCreateSeed(
  section: Extract<DeclaredSection, { kind: "relation" }>,
  targetKey: string,
  seedField: EntityField | undefined,
  intent: string | undefined,
  intents: CompiledEntity["fieldModel"]["intents"],
  context: string,
) {
  if (!section.createSeed) return {};
  if (!seedField || !intent)
    throw new EntityDeclarationError(
      `${context}: createSeed requires a compatible create intent.`,
    );
  const intentFields = new Set(intents?.fields[intent] ?? []);
  for (const targetField of Object.keys(section.createSeed)) {
    if (!intentFields.has(targetField))
      throw new EntityDeclarationError(
        `${context}: createSeed field "${targetField}" is not in ${targetKey}'s "${intent}" create intent.`,
      );
  }
  return { createSeed: section.createSeed };
}

function resolveRelationColumns(
  section: Extract<DeclaredSection, { kind: "relation" }>,
  target: CompiledEntity,
  backReferenceColumn: string | null,
  context: string,
): readonly string[] {
  if (section.columns !== null) return section.columns;
  const embeddedColumns = target.inspector.list.embeddedColumns;
  if (embeddedColumns === null)
    throw new EntityDeclarationError(
      `${context}: ${target.key} declares no presentation.list.embeddedColumns; declare embeddedColumns on ${target.key} or explicit columns on the section.`,
    );
  return backReferenceColumn === null
    ? [...embeddedColumns]
    : embeddedColumns.filter((column) => column !== backReferenceColumn);
}

/** Resolve relation sections only after inverse relations, filters and sections exist. */
export function resolveRelationSectionPlans(
  entities: readonly CompiledEntity[],
): CompiledEntity[] {
  const byKey = new Map(entities.map((entity) => [entity.key, entity]));
  return entities.map((entity) => ({
    ...entity,
    inspector: {
      ...entity.inspector,
      pageSections: entity.inspector.pageSections.map((section) => {
        if (section.kind !== "relation") return section;
        const context = `${entity.key}.presentation.sections[${section.id}]`;
        const relation = entity.relations.find(
          (candidate) => candidate.key === section.relation,
        );
        const target = relation && byKey.get(relation.target);
        if (!target || !relation)
          throw new EntityDeclarationError(
            `${context}: missing relation target.`,
          );
        const descriptor = target.filterDescriptors.find(
          (candidate) => candidate.columnId === section.filter.descriptor,
        );
        if (!descriptor || descriptor.wire.kind !== "param")
          throw new EntityDeclarationError(
            `${context}: relation requires a scalar filter binding.`,
          );
        const intents = target.fieldModel.intents;
        const compatible = (field: EntityField) =>
          intents?.create.filter((intent) =>
            intents.fields[intent]?.includes(field.key),
          ) ?? [];
        // Aliases are compared with actual declared fields; naming conventions stay out of clients.
        const direct = target.fieldModel.fields.find(
          (field) =>
            field.key === descriptor.field ||
            field.key === descriptor.columnId ||
            `${field.key}Filter` === descriptor.field,
        );
        let seedField = section.prefill
          ? target.fieldModel.fields.find(
              (field) => field.key === section.prefill?.field,
            )
          : direct && compatible(direct).length > 0
            ? direct
            : undefined;
        if (!seedField && !section.prefill) {
          const candidates = target.fieldModel.fields.filter(
            (field) =>
              descriptor.brandRef !== null &&
              field.reference?.entity === descriptor.brandRef.entity &&
              compatible(field).length > 0,
          );
          if (candidates.length > 1)
            throw new EntityDeclarationError(
              `${context}: ambiguous create reference; declare prefill.field.`,
            );
          seedField = candidates[0];
        }
        const choices = seedField ? compatible(seedField) : [];
        const explicitIntent = section.prefill?.intent;
        const defaultIntent = intents?.create[0];
        const intent =
          explicitIntent ??
          (defaultIntent && choices.includes(defaultIntent)
            ? defaultIntent
            : choices.length === 1
              ? choices[0]
              : undefined);
        if (explicitIntent && !choices.includes(explicitIntent))
          throw new EntityDeclarationError(
            `${context}: prefill.intent does not create prefill.field.`,
          );
        if (!intent && choices.length > 1)
          throw new EntityDeclarationError(
            `${context}: ambiguous create intent; declare prefill.intent.`,
          );
        if (section.prefill && (!seedField || !intent))
          throw new EntityDeclarationError(
            `${context}: prefill has no compatible create intent.`,
          );
        const backReference =
          direct?.reference?.entity === entity.key ? direct : undefined;
        const backReferenceColumn = backReference
          ? (backReference.display.columnId ?? backReference.key)
          : null;
        const resolvedColumns = resolveRelationColumns(
          section,
          target,
          backReferenceColumn,
          context,
        );
        return {
          ...section,
          plan: relationSectionPlanSchema.parse({
            target: target.key,
            descriptorId: descriptor.columnId,
            filterKey: descriptor.wire.name,
            urlKey: descriptor.urlKey,
            subtree: descriptor.subtree,
            seed:
              seedField && intent
                ? {
                    field: seedField.key,
                    intent,
                    fields: [...(intents?.fields[intent] ?? [])],
                  }
                : null,
            seedMultiple: seedField?.reference?.multiple === true,
            ...validatedRelationCreateSeed(
              section,
              target.key,
              seedField,
              intent,
              intents,
              context,
            ),
            columns: resolvedColumns,
            sort: section.sort ?? relationDefaultSort(target, context),
            limit: section.limit,
            // A section that holds nothing back reads every row at once.
            pageSize:
              section.limit ?? (section.rows === "all" ? MAX_PAGE_SIZE : 50),
            groupBy: section.groupBy,
            backReferenceColumn,
            derived: relation.provenance.kind === "derived",
          }),
        };
      }),
    },
  }));
}
