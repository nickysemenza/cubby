import type { Entity } from "./entity-core";
import type {
  EntityFilterDescriptorMetadata,
  EntityKernelFacts,
} from "./entity-projection-types";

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

type FilterDefaultKey = keyof typeof FILTER_DESCRIPTOR_DEFAULTS;

export function compactFilterDescriptor(
  descriptor: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(descriptor)) {
    if (value === undefined) continue;
    if (
      Object.hasOwn(FILTER_DESCRIPTOR_DEFAULTS, key) &&
      // SAFETY: Object.hasOwn proves key is a key of FILTER_DESCRIPTOR_DEFAULTS.
      FILTER_DESCRIPTOR_DEFAULTS[key as FilterDefaultKey] === value
    ) {
      continue;
    }
    out[key] = value;
  }
  return out;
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

function hydrateJson<T>(raw: string): T {
  // SAFETY: raw is emitted verbatim by `pnpm generate` from typed compiler output.
  return JSON.parse(raw) as T;
}

type CompactKernelFactsEntry = Omit<EntityKernelFacts, "filterDescriptors"> & {
  readonly filterDescriptors: readonly Record<string, unknown>[];
};

export function hydrateEntityKernelFacts(
  raw: string,
): Readonly<Record<Entity, EntityKernelFacts>> {
  const parsed = hydrateJson<Record<Entity, CompactKernelFactsEntry>>(raw);
  const out: Record<string, EntityKernelFacts> = {};
  for (const [entity, entry] of Object.entries(parsed)) {
    out[entity] = {
      ...entry,
      filterDescriptors: entry.filterDescriptors.map(hydrateFilterDescriptor),
    };
  }
  // SAFETY: the generator emits one entry for every Entity key in declaration order.
  return out as Readonly<Record<Entity, EntityKernelFacts>>;
}
