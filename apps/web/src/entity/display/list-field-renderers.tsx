import { dataQuality, scoredEntities } from "@cubby/schemas/data-quality";
import type { Entity } from "@cubby/schemas/entity";
import { entityKeys } from "@cubby/schemas/entity-roster";
import { mapRecord } from "@cubby/shared";
import { SealCheckIcon } from "@phosphor-icons/react/dist/csr/SealCheck";
import type { QueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { readRecordField } from "~/entity/entity-references";
import { getEntityWebPlugin } from "~/entity/plugin-registry";
import {
  createCubbyColumnCollection,
  type CubbyColumnCollection,
  type CubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";

import {
  implemented,
  type PresentationCoverage,
} from "../presentation-coverage";
import { DataQualityValue } from "./data-quality-value";
import type { ListRenderer } from "./list-renderer-types";
import { progressListRenderer } from "./list-renderers/generic-progress";
import { stateListRenderer } from "./list-renderers/generic-state";

/**
 * The one `dataQuality` column every scored entity shares: how much is missing,
 * in its condition tone. Its id is also the sort field, so the
 * column header sorts by what is missing (asc = most missing first — the worklist).
 */
// Only the cell's status and gaps: the Work queue's rows carry no more.
const qualityRow = z.object({
  dataQuality: dataQuality.pick({ status: true, gaps: true }).nullish(),
});
const createDataQualityColumn = <TRow extends object>(
  helper: CubbyColumnHelper<TRow>,
  scored = true,
): CubbyColumnCollection<TRow> =>
  createCubbyColumnCollection<TRow>((add) => {
    const qualityOf = (row: TRow) =>
      readRecordField(row, "dataQuality", qualityRow.shape.dataQuality);
    const missingOf = (row: TRow) => {
      const quality = qualityOf(row);
      return !quality || quality.status === "not_assessed"
        ? null
        : quality.gaps.length;
    };
    add(
      // A not-assessed row sinks below every assessed row in both directions,
      // matching the server's `NULLS LAST`. Ascending puts most missing first.
      helper.accessor((row) => missingOf(row) ?? undefined, {
        id: "dataQuality",
        header: () => (
          <span className="inline-flex items-center" title="Data quality">
            <SealCheckIcon
              className="size-3.5 text-muted-foreground"
              aria-hidden="true"
            />
            <span className="sr-only">Quality</span>
          </span>
        ),
        enableSorting: scored,
        sortDescFirst: false,
        sortUndefined: "last",
        sortFn: (left, right) =>
          (missingOf(right.original) ?? 0) - (missingOf(left.original) ?? 0),
        meta: attachCubbyColumnMeta<TRow>({
          menuLabel: "Quality",
          className: "w-11",
        }),
        cell: (info) => {
          const quality = qualityOf(info.row.original);
          return (
            <DataQualityValue
              quality={
                quality
                  ? { status: quality.status, missing: quality.gaps.length }
                  : undefined
              }
              scored={scored && quality !== null}
            />
          );
        },
      }),
    );
  });

const scoredEntitySet = new Set<string>(scoredEntities);

/**
 * Shared quality/state/progress renderers plus each loaded entity plugin's
 * declared domain list renderers.
 */
export const listRendererCoverage = () =>
  mapRecord(entityKeys, (entity) => ({
    "data-quality": implemented((helper: CubbyColumnHelper<object>) =>
      createDataQualityColumn(helper, scoredEntitySet.has(entity)),
    ),
    state: implemented(stateListRenderer(entity)),
    progress: implemented(progressListRenderer(entity)),
    ...getEntityWebPlugin(entity)?.listRenderers,
  }));

/**
 * Resolves one named list renderer through a single audited erasure boundary.
 * The manifest binds `entity`, renderer id and field; callers pass the same
 * entity's helper and receive the same entity's column collection.
 */
export function listRendererColumns<TRecord extends object>(
  queryClient: QueryClient,
  entity: Entity,
  renderer: string,
  helper: CubbyColumnHelper<TRecord>,
): CubbyColumnCollection<TRecord> {
  if (renderer === "data-quality") {
    return createDataQualityColumn(helper, scoredEntitySet.has(entity));
  }
  if (renderer === "state") {
    // SAFETY: `stateListRenderer` operates on any record shape for `entity`.
    const rendered: unknown = stateListRenderer(entity)(
      helper as never,
      queryClient,
    );
    // SAFETY: `stateListRenderer` returns a column collection for `TRecord`.
    return rendered as CubbyColumnCollection<TRecord>;
  }
  if (renderer === "progress") {
    // SAFETY: `progressListRenderer` operates on any record shape for `entity`.
    const rendered: unknown = progressListRenderer(entity)(
      helper as never,
      queryClient,
    );
    // SAFETY: `progressListRenderer` returns a column collection for `TRecord`.
    return rendered as CubbyColumnCollection<TRecord>;
  }
  const disposition: PresentationCoverage<ListRenderer<never>> | undefined =
    getEntityWebPlugin(entity)?.listRenderers?.[renderer];
  if (disposition === undefined) {
    throw new Error(`No web list renderer coverage for ${entity}.${renderer}`);
  }
  if (disposition.kind !== "implemented") {
    throw new Error(`Web list renderer ${renderer} is not implemented`);
  }
  // SAFETY: the generated `ListRendererId<E>` registry proves the renderer
  // and helper share `entity`; only the public generic column compiler erases
  // that entity-specific row association.
  const rendered = disposition.implementation(helper as never, queryClient);
  const erasedRendered: unknown = rendered;
  // SAFETY: the lookup above bound this renderer to the same TRecord helper
  // accepted by the generic column compiler.
  return erasedRendered as CubbyColumnCollection<TRecord>;
}
