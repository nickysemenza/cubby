import type { Entity } from "@cubby/schemas/entity";
import { presetExpand } from "@cubby/schemas/entity-definitions/filter-descriptor-spec";
import type { FilterSpecCore } from "@cubby/schemas/entity-definitions/list-filters";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";

type FilterCodecDataSpec = Omit<FilterSpecCore, "brand"> & {
  readonly presets?: Readonly<
    Record<string, Readonly<Record<string, string | number | boolean>>>
  >;
  readonly passthroughParam?: string;
};

const compileFilterCodec = (spec: FilterCodecDataSpec): FilterSpecCore => {
  const { presets, passthroughParam, ...rest } = spec;
  const referenceEntity: ShortcodeEntity | undefined = rest.referenceEntity;
  const expand =
    rest.expand ??
    (presets !== undefined
      ? presetExpand(new Map(Object.entries(presets)))
      : passthroughParam !== undefined
        ? (value: string) => ({ [passthroughParam]: value })
        : undefined);
  return {
    ...rest,
    ...(referenceEntity !== undefined
      ? { brand: (value: string) => parseShortcodeFor(referenceEntity, value) }
      : {}),
    ...(expand !== undefined ? { expand } : {}),
  };
};

/** Compile data-only generated filter codec specs into runtime `FilterSpecCore` arrays. */
export function compileEntityFilterCodecs(
  specs: Readonly<Record<Entity, readonly FilterCodecDataSpec[]>>,
): Record<Entity, readonly FilterSpecCore[]> {
  // SAFETY: every `Entity` key in `specs` is preserved with its compiled `FilterSpecCore[]`.
  return Object.fromEntries(
    Object.entries(specs).map(([entity, list]) => [
      entity,
      list.map(compileFilterCodec),
    ]),
  ) as unknown as Record<Entity, readonly FilterSpecCore[]>;
}
