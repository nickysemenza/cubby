import { tsModule, tsReference } from "../../artifacts.ts";
import type { CompiledEntity, EntityArtifacts } from "../declarations.ts";

/** Every incoming edge is an explicit projection of a physical declaration. */
export const renderEntityEdgesArtifact = (
  _entities: readonly CompiledEntity[],
): EntityArtifacts => ({
  relativePath: "apps/web/src/server/generated/entity-edges.gen.ts",
  source: tsModule({
    imports: [
      { from: "~/server/db/entity-edge-types", names: ["mergeEntityEdges"] },
      {
        from: "./declared-edges.gen",
        names: ["DECLARED_EDGE_ORDINARY", "ENTITY_EDGE_OVERRIDES"],
      },
    ],
    bindings: [
      {
        name: "ENTITY_EDGES",
        factory: "mergeEntityEdges",
        args: [
          tsReference("DECLARED_EDGE_ORDINARY"),
          tsReference("ENTITY_EDGE_OVERRIDES"),
        ],
      },
    ],
  }),
});
