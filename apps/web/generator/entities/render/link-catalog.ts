import type { EdgeDefinition } from "@cubby/schemas/entity-definitions/edges";
import { tsModule, tsReference } from "../../artifacts.ts";
import type { EntityArtifacts } from "../declarations.ts";

export const renderLinkCatalog = (
  edges: readonly EdgeDefinition[],
): EntityArtifacts => {
  const kinds = Object.fromEntries(
    edges.flatMap((edge) =>
      edge.storage.kind === "link" && "fromEnd" in edge
        ? [
            [
              edge.storage.linkKind,
              {
                from: edge.from,
                to: edge.to,
                quantity: edge.storage.quantity,
                forbidSelfLink: edge.storage.forbidSelfLink,
                acyclic: edge.storage.acyclic,
                fromEnd: {
                  ...edge.fromEnd,
                  onMergeCollision: edge.storage.onMergeCollision.from,
                },
                toEnd: {
                  ...edge.toEnd,
                  onMergeCollision: edge.storage.onMergeCollision.to,
                },
              },
            ],
          ]
        : [],
    ),
  );
  return {
    relativePath: "packages/schemas/src/entity-link-catalog.gen.ts",
    source: tsModule({
      imports: [
        {
          from: "./entity-link-catalog-helpers",
          typeOnly: true,
          names: ["EntityLinkKindDeclaration", "EntityLinkKindOf"],
        },
        {
          from: "./entity-link-catalog-helpers",
          names: ["buildEntityLinkEdgeKey", "linkKindKeys"],
        },
      ],
      consts: [
        {
          name: "ENTITY_LINK_KINDS",
          value: kinds,
          satisfies: "Record<string, EntityLinkKindDeclaration>",
        },
      ],
      bindings: [
        {
          name: "entityLinkKinds",
          factory: "linkKindKeys",
          args: [tsReference("ENTITY_LINK_KINDS")],
        },
        {
          name: "entityLinkEdgeKey",
          factory: "buildEntityLinkEdgeKey",
          args: [tsReference("ENTITY_LINK_KINDS")],
        },
      ],
      types: [
        {
          name: "EntityLinkKind",
          target: "EntityLinkKindOf<typeof ENTITY_LINK_KINDS>",
        },
      ],
      exports: [
        {
          from: "./entity-link-catalog-helpers",
          typeOnly: true,
          names: ["EntityLinkEnd", "EntityLinkKindDeclaration"],
        },
      ],
    }),
  };
};
