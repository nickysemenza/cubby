import { entityRefKey } from "@cubby/schemas/entity";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import type {
  EntityGraphOutput,
  EntityGraphNode,
} from "@cubby/schemas/entity-graph";
import { entityGraphNodeSchema } from "@cubby/schemas/entity-graph";
import { entityPreviewFieldKeys } from "@cubby/schemas/entity-preview";
import { entitySummary } from "@cubby/schemas/entity-summary";

import { listEntities } from "~/entity/model/list-contracts";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { listOperations } from "~/server/entity-kernel/list-operations";
import { loadEntityReadBinding } from "~/server/entity-kernel/read-binding";
import { jsonWire } from "~/server/lib/json-wire";

/** Reuse the canonical selected-field readers for money, quantities, enums, and progress. */
export async function withGraphPreviews<
  T extends Pick<EntityGraphOutput, "nodes">,
>(context: EntityKernelContext, graph: T): Promise<T> {
  const previews = new Map<string, NonNullable<EntityGraphNode["preview"]>>();
  await Promise.all(
    listEntities.map(async (entity) => {
      const nodes = graph.nodes.filter((node) => node.entityKind === entity);
      if (!nodes.length) return;
      const presentation = entitySummary[entity].detail;
      const roster = [
        ...entityPreviewFieldKeys(entity),
        ...(presentation.hero.chip ? [presentation.hero.chip] : []),
      ];
      const fields = entityFieldModels[entity].fields;
      const binding = await loadEntityReadBinding(entity);
      const allowed = new Set(
        Object.keys(binding.repository.scaffold.readSchema.schema.shape),
      );
      const keys = [
        ...new Set(
          roster.flatMap((key) => {
            const field = fields.find((item) => item.key === key);
            const path = field?.display.readPath?.split(/[.[]/u)[0];
            return field?.readKey ? [field.readKey] : path ? [path] : [];
          }),
        ),
      ]
        .filter((key) => allowed.has(key))
        .slice(0, 12);
      if (!keys.length) return;
      const result = await (
        await listOperations(entity)
      ).listFields(
        context,
        {
          filters: { ids: nodes.map((node) => node.entityId) },
          pagination: { pageIndex: 0, pageSize: nodes.length },
        },
        keys,
      );
      for (const row of result.items) {
        // Match the list transport's Date and absent-property serialization.
        const preview = entityGraphNodeSchema.shape.preview
          .unwrap()
          .parse(jsonWire(row));
        previews.set(entityRefKey(entity, row.id), preview);
      }
    }),
  );
  return {
    ...graph,
    nodes: graph.nodes.map((node) => ({
      ...node,
      preview: previews.get(entityRefKey(node.entityKind, node.entityId)),
    })),
  };
}
