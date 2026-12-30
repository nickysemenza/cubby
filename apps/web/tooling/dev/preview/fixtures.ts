import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import { entitySummary } from "@cubby/schemas/entity-summary";
import { z } from "zod";

import { isBrowserRoutedEntity } from "~/entity/entities";
import { type ListEntity, listEntities } from "~/entity/model/list-contracts";
import { getEntityListOutputSchema } from "~/entity/model/read-schemas/list-contracts";
import { mock } from "~/lib/test/mock-schema";
import type { BaseListRow } from "~/entity/hooks/use-entity-list";
import type { ListQueryOptionsFn } from "~/entity/table/use-paginated-table-core";

export const PREVIEW_STATES = ["loading", "error", "empty", "edge"] as const;
export const previewStateSchema = z.enum(PREVIEW_STATES).catch("edge");
export type PreviewState = z.infer<typeof previewStateSchema>;

/** Entities with both a generic list read and a browser list route. */
export const PREVIEW_ENTITIES = listEntities.filter(
  (entity): entity is ListEntity & BrowserRoutedEntity =>
    isBrowserRoutedEntity(entity) &&
    entitySummary[entity].list.views.length > 0,
);
export type PreviewEntity = (typeof PREVIEW_ENTITIES)[number];
export const previewEntitySchema = z.enum(PREVIEW_ENTITIES).catch("task");

/**
 * Edge rows: schema-valid records (optionals omitted, nullables null — the
 * sparse shape a list must tolerate) with titles that stress wrapping.
 * Everything else comes from the entity's own list output schema, so a schema
 * change reshapes the preview instead of drifting from it. `fillOptionals`
 * is avoided: it can violate cross-field refinements such as amount bounds.
 */
const EDGE_TITLES = [
  "Minimal record",
  "A synthetic record whose title keeps going well past the width any list column reserves for it",
  `Unbroken-${"x".repeat(96)}`,
] as const;

function edgeRows(entity: PreviewEntity): BaseListRow[] {
  const schema = getEntityListOutputSchema(entity);
  const titleField = entitySummary[entity].titleField;
  return EDGE_TITLES.flatMap((title, index) =>
    mock(schema, { seed: index + 1 }).items.map((item) => ({
      ...item,
      [titleField]: title,
    })),
  );
}

/** A Postgres-shaped failure: error surfaces show raw diagnostics. */
function previewFailure(entity: PreviewEntity) {
  return Object.assign(
    new Error(
      `relation "${entity}_preview" does not exist (SQLSTATE 42P01) — synthetic preview failure`,
    ),
    { code: "INTERNAL_SERVER_ERROR" },
  );
}

/** The generic list's read seam, answered from fixtures instead of the Worker. */
export function previewListOperation(
  entity: PreviewEntity,
  state: PreviewState,
): ListQueryOptionsFn<object, BaseListRow> {
  let rows: BaseListRow[] | undefined;
  return (params) => ({
    queryKey: ["dev-preview", entity, state, params],
    execute: (signal) => {
      if (state === "loading")
        return new Promise((_resolve, reject) => {
          const abort = () => {
            const reason: unknown = signal.reason;
            reject(
              reason instanceof Error
                ? reason
                : new Error("Preview aborted", { cause: reason }),
            );
          };
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
        });
      if (state === "error") return Promise.reject(previewFailure(entity));
      rows ??= state === "edge" ? edgeRows(entity) : [];
      return Promise.resolve({
        items: rows,
        meta: {
          ...params.pagination,
          totalCount: rows.length,
          hasNextPage: false,
        },
      });
    },
  });
}
