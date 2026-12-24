import { tsModule } from "../../artifacts.ts";
import {
  dateRangeBounds,
  EntityDeclarationError,
} from "../declaration-types.ts";
import type { CompiledEntity, EntityArtifacts } from "../declarations.ts";

interface CompiledEntityAnalyticsMeasure {
  readonly id: string;
  readonly entity: string;
  readonly localId: string;
  readonly label: string;
  readonly shortLabel: string;
  readonly domain: string;
  readonly description: string;
  readonly dateField: string;
  readonly dateKind: "date" | "timestamp";
  readonly dateFilterId: string;
  readonly value: "count" | Readonly<{ sum: string; unit: string }>;
  readonly defaultChart: string;
  readonly countNoun: readonly [string, string];
  readonly dimensions: readonly Readonly<{
    groupBy: string;
    field: string;
    filterId: string;
  }>[];
  readonly filters: readonly Readonly<{
    key: string;
    filterId: string;
  }>[];
  readonly population: readonly Readonly<{
    filterId: string;
    values: readonly string[];
  }>[];
  readonly supportsCompare: boolean;
}

const compileEntityAnalyticsMeasures = (
  entities: readonly CompiledEntity[],
): CompiledEntityAnalyticsMeasure[] => {
  const seenIds = new Set<string>();
  const compiled: CompiledEntityAnalyticsMeasure[] = [];

  for (const entity of entities) {
    const measures = entity.analytics.measures;
    if (measures.length === 0) continue;

    if (entity.table === null || !entity.ports.repository || !entity.contract) {
      throw new EntityDeclarationError(
        `${entity.key}.analytics.measures requires a table-backed kernel repository.`,
      );
    }

    const groupingByKey = new Map(
      entity.listFields.grouping.map((choice) => [choice.key, choice]),
    );
    const filterByColumnId = new Map(
      entity.filterDescriptors.map((descriptor) => [
        descriptor.columnId,
        descriptor,
      ]),
    );

    for (const measure of measures) {
      const wireId = `${entity.key}.${measure.id}`;
      const where = `${entity.key}.analytics.measures[${measure.id}]`;

      if (seenIds.has(wireId)) {
        throw new EntityDeclarationError(
          `${where} duplicates compiled measure id "${wireId}".`,
        );
      }
      seenIds.add(wireId);

      const dateGroup = groupingByKey.get(measure.dateField);
      if (
        !dateGroup ||
        dateGroup.value === null ||
        dateGroup.dateKind === null
      ) {
        throw new EntityDeclarationError(
          `${where}.dateField "${measure.dateField}" must be a compiled date or timestamp grouping field on ${entity.key}.`,
        );
      }

      const dateFilter = filterByColumnId.get(measure.dateField);
      if (!dateFilter || !dateRangeBounds(dateFilter)) {
        throw new EntityDeclarationError(
          `${where}.dateField "${measure.dateField}" must have a compiled date-range filter.`,
        );
      }

      const seenGroupBys = new Set<string>();
      const dimensions = measure.dimensions.map((dim) => {
        if (seenGroupBys.has(dim.groupBy)) {
          throw new EntityDeclarationError(
            `${where}.dimensions repeats groupBy "${dim.groupBy}".`,
          );
        }
        seenGroupBys.add(dim.groupBy);

        const groupChoice = groupingByKey.get(dim.field);
        if (
          !groupChoice ||
          groupChoice.value === null ||
          groupChoice.multiple
        ) {
          throw new EntityDeclarationError(
            `${where}.dimensions[${dim.groupBy}].field "${dim.field}" must be a compiled grouping choice on ${entity.key}.`,
          );
        }

        const filter = filterByColumnId.get(dim.filterId);
        if (
          !filter ||
          filter.wire.kind !== "param" ||
          !["multiselect", "idMulti", "boolean"].includes(filter.kind) ||
          groupChoice.filter?.columnId !== filter.columnId
        ) {
          throw new EntityDeclarationError(
            `${where}.dimensions[${dim.groupBy}].filterId "${dim.filterId}" must accept the compiled grouping key.`,
          );
        }

        return {
          groupBy: dim.groupBy,
          field: dim.field,
          filterId: dim.filterId,
        };
      });

      const seenFilterKeys = new Set<string>();
      const filters = measure.filters.map((binding) => {
        if (seenFilterKeys.has(binding.key)) {
          throw new EntityDeclarationError(
            `${where}.filters repeats key "${binding.key}".`,
          );
        }
        seenFilterKeys.add(binding.key);

        const filter = filterByColumnId.get(binding.filterId);
        if (
          !filter ||
          filter.wire.kind !== "param" ||
          !["multiselect", "idMulti", "boolean"].includes(filter.kind)
        ) {
          throw new EntityDeclarationError(
            `${where}.filters[${binding.key}].filterId "${binding.filterId}" must name a declared filter descriptor on ${entity.key}.`,
          );
        }

        return {
          key: binding.key,
          filterId: binding.filterId,
        };
      });

      const { value } = measure;
      if (
        value !== "count" &&
        !entity.fieldModel.fields.some(
          (field) => field.key === value.sum && field.kind === "number",
        )
      ) {
        throw new EntityDeclarationError(
          `${where}.value.sum "${value.sum}" must be a number field on ${entity.key}.`,
        );
      }

      for (const { filterId } of measure.population) {
        const filter = filterByColumnId.get(filterId);
        if (
          !filter ||
          filter.wire.kind !== "param" ||
          !["multiselect", "idMulti"].includes(filter.kind)
        ) {
          throw new EntityDeclarationError(
            `${where}.population "${filterId}" must name a declared multi-value filter on ${entity.key}.`,
          );
        }
      }

      compiled.push({
        id: wireId,
        entity: entity.key,
        localId: measure.id,
        label: measure.label,
        shortLabel: measure.shortLabel,
        domain: measure.domain,
        description: measure.description,
        dateField: measure.dateField,
        dateKind: dateGroup.dateKind,
        dateFilterId: dateFilter.columnId,
        value: measure.value,
        defaultChart: measure.defaultChart,
        countNoun: measure.countNoun,
        dimensions,
        filters,
        population: measure.population,
        supportsCompare: measure.supportsCompare,
      });
    }
  }

  return compiled;
};

/**
 * `entity-analytics-measures.gen.ts`: every entity-declared time-series measure
 * compiled and validated against the entity's grouping & filter descriptors.
 * Consumed by `@cubby/schemas/plot` and `domains/plot/server/sources/entity-measures.ts`.
 */
export const renderAnalyticsMeasureArtifacts = (
  entities: readonly CompiledEntity[],
): EntityArtifacts[] => {
  const measures = compileEntityAnalyticsMeasures(entities);

  return [
    {
      relativePath:
        "packages/schemas/src/generated/entity-analytics-measures.gen.ts",
      source: tsModule({
        imports: [
          {
            from: "../plot-primitives",
            typeOnly: true,
            names: ["CompiledEntityAnalyticsMeasures"],
          },
        ],
        consts: [
          {
            name: "ENTITY_ANALYTICS_MEASURES",
            value: measures,
            satisfies: "CompiledEntityAnalyticsMeasures",
          },
        ],
      }),
    },
  ];
};
