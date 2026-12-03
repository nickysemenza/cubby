import { tsModule, tsReference } from "../../artifacts.ts";
import {
  type CompiledEntity,
  dateRangeBounds,
  type EntityArtifacts,
  type FilterDescriptor,
  type SourceRef,
} from "../declarations.ts";
import { entityProjectionMaps } from "./capabilities.ts";

/**
 * One aliased runtime import per distinct `module#export`, sorted so the
 * emitted import block is stable. `alias` resolves a ref back to its
 * identifier in the generated module.
 */
export const sourceRefImports = (
  refs: readonly SourceRef[],
  prefix: string,
) => {
  const refKey = (ref: SourceRef) => `${ref.module}#${ref.export}`;
  const distinct = [
    ...new Map(refs.map((ref) => [refKey(ref), ref] as const)).values(),
  ].sort((left, right) => refKey(left).localeCompare(refKey(right)));
  const aliases = new Map(
    distinct.map((ref, index) => [refKey(ref), `${prefix}${index}`]),
  );
  const byModule = new Map<string, Array<{ export: string; alias: string }>>();
  for (const ref of distinct) {
    const imports = byModule.get(ref.module) ?? [];
    // SAFETY: every distinct ref was assigned an alias in the map above.
    imports.push({ export: ref.export, alias: aliases.get(refKey(ref))! });
    byModule.set(ref.module, imports);
  }
  const entries = [...byModule.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([from, imports]) => ({
      from,
      names: imports.map(({ export: name, alias }) => `${name} as ${alias}`),
    }));
  return {
    entries,
    imports: entries
      .map(
        ({ from, names }) =>
          `import { ${names.join(", ")} } from ${JSON.stringify(from)};`,
      )
      .join("\n"),
    // SAFETY: callers only resolve refs they passed in.
    alias: (ref: SourceRef) => aliases.get(refKey(ref))!,
  };
};

/** Preset value → the filter fields it sets, or null when none is declared as data. */
const presetTable = (
  descriptor: FilterDescriptor,
): Record<
  string,
  Readonly<Record<string, string | number | boolean>>
> | null => {
  const presets = (descriptor.options ?? []).flatMap((option) =>
    option.expand === undefined ? [] : [[option.value, option.expand] as const],
  );
  return presets.length === 0 ? null : Object.fromEntries(presets);
};

/**
 * A number range's bound keys with its declared constraints, so the web
 * editor and URL codec accept the bounds the list route does. Null for a
 * date range or any other filter.
 */
const numberRangeBounds = (descriptor: FilterDescriptor) => {
  if (
    descriptor.kind !== "range" ||
    descriptor.wire.kind !== "range" ||
    dateRangeBounds(descriptor) !== null
  )
    return null;
  const { from, to } = descriptor.wire;
  const range = descriptor.range;
  return {
    from,
    to,
    number: {
      ...(range?.nonnegative ? { nonnegative: true } : {}),
      ...(range?.int ? { int: true } : {}),
      ...(range?.describe ? { describe: range.describe } : {}),
    },
  };
};

export const renderFilterArtifacts = (
  entities: readonly CompiledEntity[],
): EntityArtifacts[] => {
  const { filters: filterEntities } = entityProjectionMaps(entities);
  const coreRefs = sourceRefImports(
    filterEntities.flatMap(({ filterDescriptors }) =>
      filterDescriptors.flatMap(({ expandRef }) =>
        expandRef ? [expandRef] : [],
      ),
    ),
    "filterRef",
  );
  const descriptorSpec = (descriptor: FilterDescriptor) => {
    const presets = presetTable(descriptor);
    const range = dateRangeBounds(descriptor) ?? numberRangeBounds(descriptor);
    return {
      columnId: descriptor.columnId,
      ...(descriptor.field === null ? {} : { field: descriptor.field }),
      ...(descriptor.urlKey === descriptor.columnId
        ? {}
        : { urlKey: descriptor.urlKey }),
      kind: descriptor.kind,
      ...(descriptor.optionSource
        ? {
            optionSource: {
              ...descriptor.optionSource,
              ...(descriptor.brandRef?.entity !== undefined
                ? { entity: descriptor.brandRef.entity }
                : {}),
            },
          }
        : {}),
      ...(descriptor.brandRef === null
        ? {}
        : {
            referenceEntity: descriptor.brandRef.entity,
            ...(descriptor.brandRef.optionsKind
              ? { referenceOptionsKind: descriptor.brandRef.optionsKind }
              : {}),
          }),
      ...(descriptor.expandRef === null
        ? {}
        : { expand: tsReference(coreRefs.alias(descriptor.expandRef)) }),
      ...(presets === null ? {} : { presets }),
      // A one-parameter range with no presets (planting `activeOn`) passes
      // its value through to that parameter.
      ...(descriptor.kind === "range" &&
      descriptor.wire.kind === "param" &&
      descriptor.expandRef === null &&
      presets === null
        ? { passthroughParam: descriptor.wire.name }
        : {}),
      ...(range === null ? {} : { range }),
      ...(descriptor.nullable === null
        ? {}
        : { nullable: descriptor.nullable }),
      ...(descriptor.match === null ? {} : { match: descriptor.match }),
      ...(descriptor.exclude === null ? {} : { exclude: descriptor.exclude }),
      ...(descriptor.subtree === null ? {} : { subtree: descriptor.subtree }),
      ...(descriptor.subtreeDefault === false ? { subtreeDefault: false } : {}),
      ...(descriptor.currentMember ? { currentMember: true } : {}),
      ...(descriptor.singleValue === null ? {} : { singleValue: true }),
      ...(descriptor.exclusiveGroup === null
        ? {}
        : { exclusiveGroup: descriptor.exclusiveGroup }),
      ...(descriptor.aliasOf === null ? {} : { aliasOf: descriptor.aliasOf }),
      ...(descriptor.sentinels === null
        ? {}
        : { sentinels: descriptor.sentinels }),
    };
  };
  return [
    {
      relativePath: "apps/web/src/entity/generated/entity-filter-codecs.gen.ts",
      source: tsModule({
        imports: [
          ...coreRefs.entries,
          {
            from: "../model/filter-codec-compiler",
            names: ["compileEntityFilterCodecs"],
          },
        ],
        consts: [
          {
            name: "filterCodecSpecs",
            exported: false,
            value: Object.fromEntries(
              filterEntities.map(({ key, filterDescriptors }) => [
                key,
                filterDescriptors.map(descriptorSpec),
              ]),
            ),
          },
        ],
        bindings: [
          {
            name: "generatedEntityFilterCodecs",
            factory: "compileEntityFilterCodecs",
            args: [tsReference("filterCodecSpecs")],
          },
        ],
      }),
    },
  ];
};
