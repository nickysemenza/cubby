import { tsModule, tsReference } from "../../artifacts.ts";
import type { CompiledEntity, EntityArtifacts } from "../declarations.ts";
import { entityProjectionMaps } from "./capabilities.ts";

/**
 * `entity-timelines.gen.ts`: the roster of entities with a timeline
 * capability, one branded input schema per entity (the entity's list filters
 * plus the shared window and pagination), and the one shared output schema. The timeline
 * reads the list filters, so the roster is a subset of the list roster.
 */
export const renderTimelineArtifacts = (
  entities: readonly CompiledEntity[],
): EntityArtifacts[] => {
  const { list } = entityProjectionMaps(entities);
  const timelineEntities = list.filter((entity) => entity.timeline !== null);
  const modes = Object.fromEntries(
    timelineEntities.map(({ key, timeline }) => [key, timeline]),
  );
  return [
    {
      relativePath: "apps/web/src/entity/generated/entity-timelines.gen.ts",
      source: tsModule({
        imports: [
          ...timelineEntities.flatMap(({ key, filterSchema }) =>
            filterSchema === null
              ? []
              : [
                  {
                    from: filterSchema.module,
                    names: [
                      `${filterSchema.export} as ${key}TimelineFilterFields`,
                    ],
                  },
                ],
          ),
          {
            from: "../model/entity-timeline-contracts",
            names: [
              "compileEntityTimelineInputSchema",
              "createEntityTimelineInputFor",
              "createParseEntityTimelineInput",
            ],
          },
          {
            from: "../model/entity-timeline-contracts",
            typeOnly: true,
            names: [
              "EntityTimelineInputByEntityOf",
              "EntityTimelineParamsByEntityOf",
              "ParsedEntityTimelineInputByEntityOf",
              "TimelineEntityOf",
            ],
          },
        ],
        consts: [
          {
            name: "timelineEntities",
            value: timelineEntities.map(({ key }) => key),
          },
          {
            name: "entityTimelineModes",
            value: modes,
            satisfies: 'Record<TimelineEntity, "default" | "custom">',
          },
          {
            name: "timelineVariantSpecs",
            exported: false,
            value: timelineEntities.map(({ key, filterSchema }) => ({
              entity: key,
              filters:
                filterSchema === null
                  ? null
                  : tsReference(`${key}TimelineFilterFields`),
            })),
          },
        ],
        bindings: [
          {
            name: "entityTimelineInputSchema",
            factory: "compileEntityTimelineInputSchema",
            args: [tsReference("timelineVariantSpecs")],
          },
          {
            name: "entityTimelineInputFor",
            factory: "createEntityTimelineInputFor",
            args: [tsReference("entityTimelineInputSchema")],
          },
          {
            name: "parseEntityTimelineInput",
            factory: "createParseEntityTimelineInput",
            args: [tsReference("entityTimelineInputSchema")],
          },
        ],
        types: [
          {
            name: "TimelineEntity",
            target: "TimelineEntityOf<typeof timelineEntities>",
          },
          {
            name: "EntityTimelineInputByEntity",
            target:
              "EntityTimelineInputByEntityOf<typeof entityTimelineInputSchema, TimelineEntity>",
          },
          {
            name: "ParsedEntityTimelineInputByEntity",
            target:
              "ParsedEntityTimelineInputByEntityOf<typeof entityTimelineInputSchema, TimelineEntity>",
          },
          {
            name: "EntityTimelineParamsByEntity",
            target:
              "EntityTimelineParamsByEntityOf<EntityTimelineInputByEntity>",
          },
        ],
        exports: [
          {
            from: "../model/entity-timeline-contracts",
            names: ["getEntityTimelineOutputSchema"],
          },
        ],
      }),
    },
  ];
};
