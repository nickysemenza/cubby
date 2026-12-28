import type { ImageChainQueryOptions } from "~/entity/fields/explanation/image-chain";
import type { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";

import type { EntityTimelineOperations } from "../../timeline/entity-timeline";
import type { EntityRelationTableOperations } from "../entity-relation-table";

/** Reads a record page performs; a test seam shared by both renderers. */
export interface PageOperations {
  list?: EntityRelationTableOperations;
  timeline?: EntityTimelineOperations;
  imageChain?: ImageChainQueryOptions;
  graph?: Pick<typeof entityGraph, "graph">;
}
