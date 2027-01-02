import { dataQualityTierWeight } from "@cubby/schemas/data-quality-facets";
import { tsModule, tsReference } from "../../artifacts.ts";
import type { CompiledEntity, EntityArtifacts } from "../declarations.ts";

type ScoredEntity = CompiledEntity & {
  dataQuality: NonNullable<CompiledEntity["dataQuality"]>;
};

export const qualityEntitiesFor = (
  entities: readonly CompiledEntity[],
): ScoredEntity[] =>
  entities.filter(
    (entity): entity is ScoredEntity => entity.dataQuality !== null,
  );

export const scoredEntitiesFor = (
  entities: readonly CompiledEntity[],
): ScoredEntity[] =>
  qualityEntitiesFor(entities).filter(
    (entity) => entity.descriptor.dbTable !== null,
  );

/**
 * `data-quality-checks.gen.ts`: every declared check as one global enum plus
 * the per-check facts (`facet`, `weight`, `kind`, `label`, `message`, owning
 * entity) and per-entity rosters. `@cubby/schemas/data-quality` composes its
 * public schemas from this leaf; the web registry proves every stored check id
 * has a SQL/TS binding against it.
 */
export const renderDataQualityArtifacts = (
  entities: readonly CompiledEntity[],
): EntityArtifacts[] => {
  const quality = qualityEntitiesFor(entities);
  const scored = scoredEntitiesFor(entities);
  const checks = quality.flatMap((entity) =>
    entity.dataQuality.checks.map((check) => ({
      entity: entity.key,
      ...check,
    })),
  );
  const checkIds = checks.map((check) => check.id);
  const byCheck = <T>(pick: (check: (typeof checks)[number]) => T) =>
    Object.fromEntries(checks.map((check) => [check.id, pick(check)] as const));
  const facetsOf = (entity: ScoredEntity): string[] => [
    ...new Set(entity.dataQuality.checks.map((check) => check.facet)),
  ];
  const checksModule = (key: string) =>
    key.replace(/([a-z0-9])([A-Z])/gu, "$1-$2").toLowerCase();

  return [
    {
      relativePath: "packages/schemas/src/generated/data-quality-checks.gen.ts",
      source: tsModule({
        imports: [
          {
            from: "../data-quality-facets",
            typeOnly: true,
            names: [
              "DataQualityCheckKind",
              "DataQualityCheckTier",
              "DataQualityFacetName",
            ],
          },
          {
            from: "../data-quality-helpers",
            typeOnly: true,
            names: [
              "DataQualityCheckPresentation",
              "ElementOf",
              "EntityDataCheckOf",
              "EnumOutput",
            ],
          },
          {
            from: "../data-quality-helpers",
            names: ["buildEnum", "buildEnumMap"],
          },
        ],
        consts: [
          {
            name: "qualityEntities",
            value: quality.map((entity) => entity.key),
          },
          {
            name: "scoredEntities",
            value: scored.map((entity) => entity.key),
          },
          {
            name: "dataCheckIds",
            exported: false,
            value: checkIds,
          },
          {
            name: "dataChecksByEntityIds",
            exported: false,
            value: Object.fromEntries(
              quality.map((entity) => [
                entity.key,
                entity.dataQuality.checks.map(({ id }) => id),
              ]),
            ),
          },
          {
            name: "dataCheckEntity",
            value: byCheck((check) => check.entity),
            satisfies: "Record<DataCheck, QualityEntity>",
          },
          {
            name: "dataCheckFacet",
            value: byCheck((check) => check.facet),
            satisfies: "Record<DataCheck, DataQualityFacetName>",
          },
          {
            name: "dataCheckKind",
            value: byCheck((check) => check.kind),
            satisfies: "Record<DataCheck, DataQualityCheckKind>",
          },
          {
            name: "dataCheckWeight",
            value: byCheck((check) =>
              check.kind === "defect" || check.scoring === "unscored"
                ? 0
                : dataQualityTierWeight[check.tier],
            ),
            satisfies: "Record<DataCheck, 0 | 1 | 2 | 3>",
          },
          {
            name: "dataCheckTier",
            value: byCheck((check) =>
              check.kind === "defect" || check.scoring === "unscored"
                ? null
                : check.tier,
            ),
            satisfies: "Record<DataCheck, DataQualityCheckTier | null>",
          },
          {
            name: "dataCheckAssessed",
            value: byCheck(
              (check) =>
                check.kind !== "defect" && check.scoring !== "unscored",
            ),
            satisfies: "Record<DataCheck, boolean>",
          },
          {
            name: "dataCheckEssential",
            value: byCheck(
              (check) =>
                check.kind !== "defect" &&
                check.scoring !== "unscored" &&
                check.tier === "essential",
            ),
            satisfies: "Record<DataCheck, boolean>",
          },
          {
            name: "dataCheckExemptible",
            value: byCheck((check) => check.exceptions !== "forbidden"),
            satisfies: "Record<DataCheck, boolean>",
          },
          {
            name: "dataCheckLabel",
            value: byCheck((check) => check.label),
            satisfies: "Record<DataCheck, string>",
          },
          {
            name: "dataCheckMessage",
            value: byCheck((check) => check.message),
            satisfies: "Record<DataCheck, string>",
          },
          {
            name: "dataCheckPresentation",
            value: byCheck((check) => ({
              satisfiedLabel: check.satisfiedLabel,
              placement: check.placement,
            })),
            satisfies: "Record<DataCheck, DataQualityCheckPresentation>",
          },
          {
            name: "dataQualityFacets",
            value: Object.fromEntries(
              quality.map((entity) => [entity.key, facetsOf(entity)]),
            ),
            satisfies: "Record<QualityEntity, readonly DataQualityFacetName[]>",
          },
          {
            name: "relatedDataQualityEntities",
            value: Object.fromEntries(
              quality.map((entity) => [entity.key, entity.dataQuality.related]),
            ),
            satisfies: "Record<QualityEntity, readonly ScoredEntity[]>",
          },
          {
            name: "dataQualityExceptionEntities",
            value: Object.fromEntries(
              quality.map((entity) => [
                entity.key,
                entity.dataQuality.exceptions,
              ]),
            ),
            satisfies: "Record<QualityEntity, boolean>",
          },
        ],
        bindings: [
          {
            name: "dataCheck",
            factory: "buildEnum",
            args: [tsReference("dataCheckIds")],
          },
          {
            name: "dataChecksByEntity",
            factory: "buildEnumMap",
            args: [tsReference("dataChecksByEntityIds")],
          },
        ],
        types: [
          {
            name: "QualityEntity",
            target: "ElementOf<typeof qualityEntities>",
          },
          {
            name: "ScoredEntity",
            target: "ElementOf<typeof scoredEntities>",
          },
          {
            name: "DataCheck",
            target: "EnumOutput<typeof dataCheck>",
          },
          {
            name: "DataCheckOf",
            params: "E extends QualityEntity",
            target: "EntityDataCheckOf<typeof dataChecksByEntity, E>",
          },
        ],
      }),
    },
    {
      relativePath: "apps/web/src/server/generated/data-quality-entries.gen.ts",
      source: tsModule({
        imports: [
          {
            from: "~/server/generic/data-quality/repo/stored-registry",
            typeOnly: true,
            names: ["StoredQualityEntries"],
          },
          ...scored.map((entity) => ({
            from: `~/server/generic/data-quality/repo/checks/${checksModule(entity.key)}`,
            names: [`${entity.key}Checks`],
          })),
        ],
        consts: [
          {
            name: "STORED_QUALITY_ENTRIES",
            value: Object.fromEntries(
              scored.map((entity) => [
                entity.key,
                tsReference(`${entity.key}Checks`),
              ]),
            ),
            satisfies: "StoredQualityEntries",
          },
        ],
      }),
    },
  ];
};
