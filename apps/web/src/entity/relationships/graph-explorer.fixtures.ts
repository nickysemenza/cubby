import type { EntityRef } from "@cubby/schemas/entity";
import type { EntityGraphExploreOutput } from "@cubby/schemas/entity-graph";
import { testShortcode } from "@cubby/schemas/testing";

import { graphRefKey } from "./entity-graph-state";

export const root: EntityRef = { entityKind: "vendor", entityId: "VEN-2345" };

export const member = (index: number): EntityRef => ({
  entityKind: "purchase",
  entityId: testShortcode("purchase", `graph-member-${index}`),
});

export function fixture(
  start: EntityRef,
  members: EntityRef[],
  total = members.length,
  nextOffset: number | null = null,
): EntityGraphExploreOutput {
  const edges = members.map((ref) => ({
    id: `${graphRefKey(start)}>${graphRefKey(ref)}`,
    source: start,
    target: ref,
    label: "Connected records",
    relationshipKey: "members",
    sourceKey: "fixture.members",
    provenance: [],
  }));
  return {
    nodes: [start, ...members].map((ref) => ({
      ...ref,
      label: `Fixture ${ref.entityId}`,
      metadata: {},
    })),
    edges,
    branches: [
      {
        root: start,
        relationshipKey: "members",
        label: "Connected records",
        target: "purchase",
        items: members,
        totalCount: total,
        nextOffset,
        edgeIds: edges.map((edge) => edge.id),
      },
    ],
    paths: [],
    truncated: nextOffset !== null,
    completion: { status: "depth-limit", requestedDepth: 1, reachedDepth: 1 },
  };
}
