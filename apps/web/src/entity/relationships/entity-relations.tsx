import type { Entity } from "@cubby/schemas/entity";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { useRouter } from "@tanstack/react-router";
import { useMemo } from "react";

import { Stack } from "~/ui/surfaces/stack";

import { graphRefKey } from "./entity-graph-state";
import { GraphExplorer } from "./graph-explorer";

export function supportsEntityGraph(entity: Entity) {
  return entityRoster[entity].graph;
}

export function EntityRelations({
  entity,
  sourceId,
}: {
  entity: Entity;
  sourceId: string;
}) {
  const router = useRouter();
  const root = useMemo(
    () => ({ entityKind: entity, entityId: sourceId }),
    [entity, sourceId],
  );
  if (!supportsEntityGraph(entity)) return null;
  return (
    <Stack gap="md">
      <GraphExplorer
        key={graphRefKey(root)}
        root={root}
        embedded
        onRootChange={(value) =>
          void router.navigate({
            to: "/graph",
            search: { source: value.entityKind, id: value.entityId },
          })
        }
      />
    </Stack>
  );
}
