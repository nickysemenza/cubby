import { tsModule, tsReference } from "../../artifacts.ts";
import { EntityDeclarationError } from "../declarations.ts";
import type {
  CompiledEntity,
  EntityArtifacts,
  RelationMutation,
} from "../declarations.ts";

/**
 * Every literal relationship mutation (`attach`/`detach` on an entity's
 * relation), compiled into the browser/MCP command and result schemas plus
 * the kernel dispatch that executes and previews them. One render pass keeps
 * command, result, and dispatch correlated by the same `entity:relation` key
 * space instead of drifting across independently hand-maintained rosters.
 */
export const renderRelationArtifacts = (
  entities: readonly CompiledEntity[],
): EntityArtifacts[] => {
  const relationLists = entities.flatMap((entity) => entity.relationLists);
  const relationMutations = entities.flatMap(
    (entity) => entity.relationMutations,
  );
  const relationMutationKeys = relationMutations.map(
    ({ entity, relation }) => `${entity}:${relation}`,
  );
  if (new Set(relationMutationKeys).size !== relationMutationKeys.length) {
    throw new EntityDeclarationError("Relation mutation keys must be unique.");
  }

  const distinctByModuleExport = (
    refs: readonly RelationMutation["itemSchema"][],
  ) => [
    ...new Map(
      refs.map((ref) => [`${ref.module}#${ref.export}`, ref] as const),
    ).values(),
  ];

  const distinctRefs = (refs: readonly RelationMutation["itemSchema"][]) =>
    distinctByModuleExport(refs)
      .sort((left, right) =>
        `${left.module}#${left.export}`.localeCompare(
          `${right.module}#${right.export}`,
        ),
      )
      .map(({ module, export: exportName }) => ({
        from: module,
        names: [exportName],
      }));

  const relationListEntities = [
    ...new Set(relationLists.map(({ entity }) => entity)),
  ];
  const relationListRelations = [
    ...new Set(relationLists.map(({ relation }) => relation)),
  ];
  const distinctListRowSchemas = distinctByModuleExport(
    relationLists.map(({ rowSchema }) => rowSchema),
  );

  const mutationSpecsFor = (audience: "browser" | "mcp" | null) =>
    (audience === null
      ? relationMutations
      : relationMutations.filter(({ audiences }) =>
          audiences.includes(audience),
        )
    ).map(({ entity, relation, target, itemSchema }) => ({
      entity,
      relation,
      target,
      itemSchema: tsReference(itemSchema.export),
    }));

  const mcpRelationMutations = relationMutations.filter(({ audiences }) =>
    audiences.includes("mcp"),
  );
  const distinctMcpItemSpecs = [
    ...new Map(
      mcpRelationMutations.map(({ itemSchema, target }) => [
        `${itemSchema.module}#${itemSchema.export}:${target}`,
        { target, itemSchema: tsReference(itemSchema.export) },
      ]),
    ).values(),
  ];

  return [
    {
      // Client-safe: the `entity.relation` operation contract imports it.
      relativePath:
        "apps/web/src/entity/generated/entity-relation-lists.gen.ts",
      source: tsModule({
        imports: [
          ...distinctRefs(relationLists.map(({ rowSchema }) => rowSchema)),
          {
            from: "../model/relation-list-contracts",
            names: [
              "compileRelationListCommandSchema",
              "compileRelationListInputSchema",
              "compileRelationListOutputSchema",
              "compileRelationListResultSchema",
            ],
          },
          {
            from: "../model/relation-list-contracts",
            typeOnly: true,
            names: ["SchemaOutput"],
          },
        ],
        consts: [
          {
            name: "relationListSpecs",
            exported: false,
            value: relationLists.map(({ entity, relation, rowSchema }) => ({
              entity,
              relation,
              rowSchema: tsReference(rowSchema.export),
            })),
          },
          {
            name: "relationListMeta",
            exported: false,
            value: {
              entities: relationListEntities,
              relations: relationListRelations,
            },
          },
          {
            name: "relationListRowSchemas",
            exported: false,
            value: distinctListRowSchemas.map(({ export: name }) =>
              tsReference(name),
            ),
          },
        ],
        bindings: [
          {
            name: "generatedEntityRelationListCommandSchema",
            factory: "compileRelationListCommandSchema",
            args: [tsReference("relationListSpecs")],
          },
          {
            name: "generatedEntityRelationListResultSchema",
            factory: "compileRelationListResultSchema",
            args: [tsReference("relationListSpecs")],
          },
          {
            name: "generatedEntityRelationListInputSchema",
            factory: "compileRelationListInputSchema",
            args: [
              tsReference("relationListMeta"),
              tsReference("generatedEntityRelationListCommandSchema"),
            ],
          },
          {
            name: "generatedEntityRelationListOutputSchema",
            factory: "compileRelationListOutputSchema",
            args: [
              tsReference("relationListMeta"),
              tsReference("relationListRowSchemas"),
            ],
          },
        ],
        types: [
          {
            name: "GeneratedEntityRelationListCommand",
            target:
              "SchemaOutput<typeof generatedEntityRelationListCommandSchema>",
          },
        ],
      }),
    },
    {
      relativePath:
        "apps/web/src/entity/generated/relation-mutation-targets.gen.ts",
      source: tsModule({
        consts: [
          {
            // Zero-import client-safe table so cache-tags.ts (in the root
            // entry's static closure) never pulls lazy entity schemas.
            name: "generatedRelationMutationTargets",
            value: Object.fromEntries(
              relationMutations.map(({ entity, relation, target }) => [
                `${entity}:${relation}`,
                target,
              ]),
            ),
          },
        ],
      }),
    },
    {
      relativePath:
        "apps/web/src/server/generated/entity-relation-contracts.gen.ts",
      source: tsModule({
        imports: [
          ...distinctRefs(
            relationMutations.map(({ itemSchema }) => itemSchema),
          ),
          {
            from: "~/entity/model/relation-contracts",
            names: [
              "compileMcpRelationPreviewInputSchema",
              "compileRelationCommandSchema",
              "compileRelationResultSchema",
              "createGeneratedEntityRelationTarget",
            ],
          },
          {
            from: "~/entity/model/relation-contracts",
            typeOnly: true,
            names: ["SchemaOutput"],
          },
        ],
        consts: [
          {
            name: "allRelationMutationSpecs",
            exported: false,
            value: mutationSpecsFor(null),
          },
          {
            name: "browserRelationMutationSpecs",
            exported: false,
            value: mutationSpecsFor("browser"),
          },
          {
            name: "mcpRelationMutationSpecs",
            exported: false,
            value: mutationSpecsFor("mcp"),
          },
          {
            name: "mcpPreviewMeta",
            exported: false,
            value: {
              entities: [
                ...new Set(mcpRelationMutations.map(({ entity }) => entity)),
              ],
              relations: [
                ...new Set(
                  mcpRelationMutations.map(({ relation }) => relation),
                ),
              ],
              itemSpecs: distinctMcpItemSpecs,
            },
          },
          {
            name: "relationTargets",
            exported: false,
            value: Object.fromEntries(
              relationMutations.map(({ entity, relation, target }) => [
                `${entity}:${relation}`,
                target,
              ]),
            ),
          },
        ],
        bindings: [
          {
            name: "generatedEntityRelationCommandSchema",
            exported: false,
            factory: "compileRelationCommandSchema",
            args: [tsReference("allRelationMutationSpecs")],
          },
          {
            name: "generatedBrowserEntityRelationCommandSchema",
            factory: "compileRelationCommandSchema",
            args: [tsReference("browserRelationMutationSpecs")],
          },
          {
            name: "generatedMcpEntityRelationCommandSchema",
            factory: "compileRelationCommandSchema",
            args: [tsReference("mcpRelationMutationSpecs")],
          },
          {
            name: "generatedMcpEntityRelationPreviewInputSchema",
            factory: "compileMcpRelationPreviewInputSchema",
            args: [
              tsReference("mcpPreviewMeta"),
              tsReference("generatedMcpEntityRelationCommandSchema"),
            ],
          },
          {
            name: "generatedEntityRelationMutationResultSchema",
            factory: "compileRelationResultSchema",
            args: [tsReference("allRelationMutationSpecs")],
          },
          {
            name: "generatedEntityRelationTarget",
            factory: "createGeneratedEntityRelationTarget",
            args: [tsReference("relationTargets")],
          },
        ],
        types: [
          {
            name: "GeneratedEntityRelationCommand",
            target: "SchemaOutput<typeof generatedEntityRelationCommandSchema>",
          },
        ],
        exports: [
          {
            from: "~/entity/model/relation-contracts",
            names: ["generatedEntityRelationItemIds"],
          },
        ],
      }),
    },
    {
      relativePath:
        "apps/web/src/server/generated/entity-relation-bindings.gen.ts",
      source: tsModule({
        imports: [
          ...distinctRefs(
            [...relationMutations, ...relationLists].map(
              ({ adapter }) => adapter,
            ),
          ),
          {
            from: "~/server/entity-kernel/relation-bindings",
            names: [
              "createExecuteGeneratedRelationMutation",
              "createListGeneratedRelation",
              "createPreviewGeneratedRelationMutation",
            ],
          },
        ],
        consts: [
          {
            name: "relationMutationAdapters",
            exported: false,
            value: Object.fromEntries(
              relationMutations.map(({ entity, relation, adapter }) => [
                `${entity}:${relation}`,
                tsReference(adapter.export),
              ]),
            ),
          },
          {
            name: "relationListAdapters",
            exported: false,
            value: Object.fromEntries(
              relationLists.map(({ entity, relation, adapter }) => [
                `${entity}:${relation}`,
                tsReference(adapter.export),
              ]),
            ),
          },
        ],
        bindings: [
          {
            name: "executeGeneratedRelationMutation",
            factory: "createExecuteGeneratedRelationMutation",
            args: [tsReference("relationMutationAdapters")],
          },
          {
            name: "previewGeneratedRelationMutation",
            factory: "createPreviewGeneratedRelationMutation",
            args: [tsReference("relationMutationAdapters")],
          },
          {
            name: "listGeneratedRelation",
            factory: "createListGeneratedRelation",
            args: [tsReference("relationListAdapters")],
          },
        ],
      }),
    },
  ];
};
