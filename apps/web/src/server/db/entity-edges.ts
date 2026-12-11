import {
  DECLARED_EDGE_ORDINARY,
  ENTITY_EDGE_OVERRIDES,
} from "~/server/generated/declared-edges.gen";

import { mergeEntityEdges } from "./entity-edge-types";

/** Every incoming edge is an explicit projection of a physical declaration. */
export const ENTITY_EDGES = /* @__PURE__ */ mergeEntityEdges(
  DECLARED_EDGE_ORDINARY,
  ENTITY_EDGE_OVERRIDES,
);
