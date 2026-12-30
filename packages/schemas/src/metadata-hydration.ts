import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import { lazyRecord, recordKeys } from "@cubby/schemas/values/record";
import type { Entity } from "./entity-core";
import type { EntityDescriptor } from "./entity-manifest";
import type {
  BrowserFilterDescriptor,
  EntityMetadataSlice,
  GeneratedEntityListFields,
  GeneratedStoredDerivedEntry,
} from "./entity-metadata-types";
import type {
  AttributeSection,
  EntityFilterDescriptorMetadata,
  EntityKernelFacts,
  GeneratedEntityFieldModel,
  GeneratedListFieldPresentation,
} from "./entity-projection-types";
import type { EntitySummary } from "./entity-summary-types";
import type { GeneratedAuditFieldMap } from "./generated/entity-literal-types.gen";

/**
 * Default values elided from compact generated filter descriptors.
 * Keeping defaults in one table ensures compact <-> hydrate is lossless.
 */
const FILTER_DESCRIPTOR_DEFAULTS = {
  field: null,
  options: null,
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
  match: null,
  exclude: null,
  subtree: null,
  currentMember: false,
  singleValue: null,
  exclusiveGroup: null,
  aliasOf: null,
  sentinels: null,
} as const;

const BROWSER_FILTER_DEFAULTS = {
  field: null,
  options: null,
  optionsKey: null,
  label: null,
  schemaDescription: null,
  deriveSchema: false,
  schemaFromRead: false,
  schemaRef: null,
  stored: null,
  anyOf: null,
  derived: null,
  range: null,
  nullable: null,
  match: null,
  exclude: null,
  subtree: null,
  currentMember: false,
  singleValue: null,
  exclusiveGroup: null,
  aliasOf: null,
  sentinels: null,
  expandRule: null,
  brand: null,
  optionSource: null,
} as const;

const FIELD_DEFAULTS = {
  dateRange: null,
  nullable: false,
  requiredOnCreate: false,
  description: null,
  storedKey: null,
  storedPath: null,
  reference: null,
  provenance: null,
  explanation: null,
  resolution: null,
  control: null,
} as const;

const DISPLAY_DEFAULTS = {
  list: false,
  detail: true,
  detailOrder: null,
  standard: null,
  width: null,
  priority: null,
  readPath: null,
  labelPath: null,
  emptyLabel: null,
  format: null,
  renderer: null,
  mobile: null,
  referencePreviewLimit: null,
  listHidden: false,
  inlineEdit: null,
  columnLabel: null,
  valueOptions: null,
  icon: null,
  preview: false,
  columnId: null,
  groupable: false,
  sortable: false,
  filterable: false,
} as const;

const CONTROL_DEFAULTS = {
  renderer: null,
  options: null,
  width: null,
  placeholder: null,
  initial: null,
  required: null,
  suggest: null,
} as const;

const UNAVAILABLE_SORT_REASON = "Sorting is unavailable for this field.";
const UNAVAILABLE_GROUP_REASON = "Grouping is unavailable for this field.";
const UNAVAILABLE_FILTER_REASON = "Filtering is unavailable for this field.";

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripDefaults(
  obj: Readonly<Record<string, unknown>>,
  defaults: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    if (Object.hasOwn(defaults, key) && defaults[key] === value) continue;
    out[key] = value;
  }
  return out;
}

export function compactFilterDescriptor(
  descriptor: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return stripDefaults(descriptor, FILTER_DESCRIPTOR_DEFAULTS);
}

export function compactBrowserFilterDescriptor(
  descriptor: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return stripDefaults(descriptor, BROWSER_FILTER_DEFAULTS);
}

export function compactFieldModel(
  model: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const rawFields = Array.isArray(model.fields) ? model.fields : [];
  const compactFields = rawFields.map((entry) => {
    if (!isRecord(entry)) return entry;
    const stripped = stripDefaults(entry, FIELD_DEFAULTS);
    if (isRecord(entry.display)) {
      stripped.display = stripDefaults(entry.display, DISPLAY_DEFAULTS);
    }
    if (isRecord(entry.control)) {
      stripped.control = stripDefaults(entry.control, CONTROL_DEFAULTS);
    }
    return stripped;
  });
  return { ...model, fields: compactFields };
}

type CompactListPresentationItem<E extends string = Entity> = {
  readonly label: string;
  readonly icon: CrossPlatformIconName;
  readonly section?: AttributeSection;
  readonly valueType: GeneratedListFieldPresentation<E>["valueType"];
  readonly description?: string | null;
  readonly target?: E | null;
  readonly cardinality?: "one" | "many";
  readonly sort?: GeneratedListFieldPresentation<E>["sort"];
  readonly group?: GeneratedListFieldPresentation<E>["group"];
  readonly filter?: GeneratedListFieldPresentation<E>["filter"];
};

export function compactListPresentation<E extends string = Entity>(
  presentation: Readonly<Record<string, GeneratedListFieldPresentation<E>>>,
): Record<string, CompactListPresentationItem<E>> {
  const out: Record<string, CompactListPresentationItem<E>> = {};
  for (const [key, entry] of Object.entries(presentation)) {
    const item: {
      label: string;
      icon: CrossPlatformIconName;
      section?: AttributeSection;
      valueType: GeneratedListFieldPresentation<E>["valueType"];
      description?: string | null;
      target?: E | null;
      cardinality?: "one" | "many";
      sort?: GeneratedListFieldPresentation<E>["sort"];
      group?: GeneratedListFieldPresentation<E>["group"];
      filter?: GeneratedListFieldPresentation<E>["filter"];
    } = {
      label: entry.label,
      icon: entry.icon,
      valueType: entry.valueType,
    };
    if (entry.section !== "core") item.section = entry.section;
    if (entry.description !== null) item.description = entry.description;
    if (entry.target !== null) item.target = entry.target;
    if (entry.cardinality !== "one") item.cardinality = entry.cardinality;

    if (entry.sort.supported || entry.sort.reason !== UNAVAILABLE_SORT_REASON) {
      item.sort = entry.sort;
    }

    if (
      entry.group.supported ||
      entry.group.reason !== UNAVAILABLE_GROUP_REASON ||
      entry.group.valueType !== entry.valueType ||
      entry.group.target !== entry.target ||
      entry.group.icon !== entry.icon
    ) {
      item.group = entry.group;
    }

    if (
      entry.filter.supported ||
      entry.filter.reason !== UNAVAILABLE_FILTER_REASON ||
      entry.filter.label !== entry.label
    ) {
      item.filter = entry.filter;
    }
    out[key] = item;
  }
  return out;
}

function hydrateJson<T>(raw: string): T {
  // SAFETY: raw is emitted verbatim by `pnpm generate` from typed compiler output.
  return JSON.parse(raw) as T;
}

function hydrateFilterDescriptor(
  compact: Readonly<Record<string, unknown>>,
): EntityFilterDescriptorMetadata {
  // SAFETY: every non-default field was preserved verbatim by compactFilterDescriptor;
  // merging FILTER_DESCRIPTOR_DEFAULTS restores the full EntityFilterDescriptorMetadata shape.
  return {
    ...FILTER_DESCRIPTOR_DEFAULTS,
    ...compact,
  } as EntityFilterDescriptorMetadata;
}

function hydrateBrowserFilterDescriptor(
  compact: Readonly<Record<string, unknown>>,
): BrowserFilterDescriptor {
  // SAFETY: every non-default field was preserved verbatim by compactBrowserFilterDescriptor;
  // merging BROWSER_FILTER_DEFAULTS restores the full BrowserFilterDescriptor shape.
  return {
    ...BROWSER_FILTER_DEFAULTS,
    ...compact,
  } as BrowserFilterDescriptor;
}

function hydrateListPresentation(
  compact: Readonly<Record<string, CompactListPresentationItem>>,
): Readonly<Record<string, GeneratedListFieldPresentation>> {
  const out: Record<string, GeneratedListFieldPresentation> = {};
  for (const [key, item] of Object.entries(compact)) {
    const target = item.target ?? null;
    const description = item.description ?? null;
    const cardinality = item.cardinality ?? "one";
    const section = item.section ?? "core";
    out[key] = {
      label: item.label,
      icon: item.icon,
      section,
      description,
      target,
      valueType: item.valueType,
      cardinality,
      sort: item.sort ?? {
        supported: false,
        reason: UNAVAILABLE_SORT_REASON,
      },
      group: item.group ?? {
        supported: false,
        reason: UNAVAILABLE_GROUP_REASON,
        icon: item.icon,
        valueType: item.valueType,
        target,
      },
      filter: item.filter ?? {
        supported: false,
        reason: UNAVAILABLE_FILTER_REASON,
        label: item.label,
      },
    };
  }
  return out;
}

export function hydrateEntityDescriptor(raw: string): EntityDescriptor {
  return hydrateJson<EntityDescriptor>(raw);
}

export function hydrateEntitySummary(raw: string): EntitySummary {
  return hydrateJson<EntitySummary>(raw);
}

export function hydrateEntityFieldModel<E extends Entity = Entity>(
  raw: string,
): GeneratedEntityFieldModel<Entity, GeneratedAuditFieldMap[E]> {
  const parsed = hydrateJson<
    Omit<
      GeneratedEntityFieldModel<Entity, GeneratedAuditFieldMap[E]>,
      "fields"
    > & {
      readonly fields: readonly Record<string, unknown>[];
    }
  >(raw);
  const fields = parsed.fields.map((compact) => {
    const displayCompact = isRecord(compact.display) ? compact.display : {};
    const controlCompact = isRecord(compact.control) ? compact.control : null;
    return {
      ...FIELD_DEFAULTS,
      ...compact,
      display: {
        ...DISPLAY_DEFAULTS,
        ...displayCompact,
      },
      control:
        controlCompact === null
          ? null
          : {
              ...CONTROL_DEFAULTS,
              ...controlCompact,
            },
    };
  });
  // SAFETY: compactFieldModel preserves all non-default properties verbatim;
  // merging FIELD_DEFAULTS / DISPLAY_DEFAULTS / CONTROL_DEFAULTS restores GeneratedEntityFieldModel.
  return {
    ...parsed,
    fields,
  } as unknown as GeneratedEntityFieldModel<Entity, GeneratedAuditFieldMap[E]>;
}

type CompactSlicePayload<E extends Entity> = Omit<
  EntityMetadataSlice<E>,
  "descriptor" | "summary" | "fields" | "filterDescriptors" | "listFields"
> & {
  readonly filterDescriptors: readonly Record<string, unknown>[];
  readonly listFields: Omit<
    EntityMetadataSlice<E>["listFields"],
    "presentation"
  > & {
    readonly presentation: Readonly<
      Record<string, CompactListPresentationItem>
    >;
  };
};

export function hydrateEntityMetadataSlice<E extends Entity = Entity>(
  raw: string,
  descriptor: EntityDescriptor,
  summary: EntitySummary,
  fields: GeneratedEntityFieldModel<Entity, GeneratedAuditFieldMap[E]>,
): EntityMetadataSlice<E> {
  const parsed = hydrateJson<CompactSlicePayload<E>>(raw);
  // SAFETY: `summary` for entity E has a non-null `plural` iff E is in GeneratedPluralEntity
  // (generated from the same entity declaration).
  const typedSummary = summary as EntityMetadataSlice<E>["summary"];
  return {
    ...parsed,
    descriptor,
    summary: typedSummary,
    fields,
    filterDescriptors: parsed.filterDescriptors.map(
      hydrateBrowserFilterDescriptor,
    ),
    listFields: {
      ...parsed.listFields,
      presentation: hydrateListPresentation(parsed.listFields.presentation),
    },
  };
}

/** One JSON payload per entity, parsed when that entity is first read. */
type EntityPayloads = Readonly<Record<Entity, string>>;

export function hydrateEntityListFields(
  raw: EntityPayloads,
): GeneratedEntityListFields {
  // SAFETY: the generator emits each entity's payload under its own key.
  return lazyRecord(recordKeys(raw), (entity) =>
    hydrateJson(raw[entity]),
  ) as GeneratedEntityListFields;
}

export function hydrateStoredDerived(
  raw: string,
): readonly GeneratedStoredDerivedEntry[] {
  return hydrateJson<readonly GeneratedStoredDerivedEntry[]>(raw);
}

type CompactKernelFactsEntry = Omit<EntityKernelFacts, "filterDescriptors"> & {
  readonly filterDescriptors: readonly Record<string, unknown>[];
};

export function hydrateEntityKernelFacts(
  raw: EntityPayloads,
): Readonly<Record<Entity, EntityKernelFacts>> {
  return lazyRecord(recordKeys(raw), (entity) => {
    const entry = hydrateJson<CompactKernelFactsEntry>(raw[entity]);
    return {
      ...entry,
      filterDescriptors: entry.filterDescriptors.map(hydrateFilterDescriptor),
    };
  });
}
