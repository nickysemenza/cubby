import { dataQuality, scoredEntities } from "@cubby/schemas/data-quality";
import type { Entity } from "@cubby/schemas/entity";
import { entityKeys } from "@cubby/schemas/entity-roster";
import { mapRecord } from "@cubby/shared";
import { CaretDownIcon } from "@phosphor-icons/react/dist/csr/CaretDown";
import { SealCheckIcon } from "@phosphor-icons/react/dist/csr/SealCheck";
import type { QueryClient } from "@tanstack/react-query";
import { cn } from "cn";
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
import { useQualityDrawer } from "./quality-drawer";
import type { ListRenderer } from "./list-renderer-types";
import { progressListRenderer } from "./list-renderers/generic-progress";
import { stateListRenderer } from "./list-renderers/generic-state";

/**
 * The one `dataQuality` column every scored entity shares: the 0–100 score,
 * its per-check bar and the points still held back, in its condition tone.
 * Its id is also the sort field: ascending is the worklist (unresolved
 * defects first, then the lowest score), matching the server's order. In a
 * list that hosts Quality drawers the cell opens the row's breakdown inline.
 */

const qualityRow = z.object({
  dataQuality: dataQuality
    .pick({
      status: true,
      score: true,
      passed: true,
      missing: true,
      exempt: true,
      gaps: true,
      exceptions: true,
    })
    .partial({ exceptions: true })
    .nullish(),
});
const createDataQualityColumn = <TRow extends object>(
  helper: CubbyColumnHelper<TRow>,
  scored = true,
): CubbyColumnCollection<TRow> =>
  createCubbyColumnCollection<TRow>((add) => {
    const qualityOf = (row: TRow) =>
      readRecordField(row, "dataQuality", qualityRow.shape.dataQuality);
    /** `[defect rank, score]`, the server's `ORDER BY dataQuality` keys. */
    const rankOf = (row: TRow) => {
      const quality = qualityOf(row);
      if (!quality || quality.status === "not_assessed") return null;
      return [
        quality.status === "defect" ? 0 : 1,
        quality.score ?? Number.POSITIVE_INFINITY,
      ] as const;
    };
    add(
      // A not-assessed row sinks below every assessed row in both directions,
      // matching the server's `NULLS LAST`.
      helper.accessor((row) => rankOf(row)?.[1] ?? undefined, {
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
        sortFn: (left, right) => {
          const a = rankOf(left.original) ?? [2, 0];
          const b = rankOf(right.original) ?? [2, 0];
          return a[0] - b[0] || a[1] - b[1];
        },
        meta: attachCubbyColumnMeta<TRow>({
          menuLabel: "Quality",
          className: "w-28",
        }),
        cell: (info) => (
          <QualityCell
            rowId={info.row.id}
            quality={qualityOf(info.row.original)}
            scored={scored}
          />
        ),
      }),
    );
  });

/** The cell, and with a drawer host, the toggle for the row's breakdown. */
function QualityCell({
  rowId,
  quality,
  scored,
}: {
  rowId: string;
  quality: z.infer<typeof qualityRow.shape.dataQuality> | undefined;
  scored: boolean;
}) {
  const drawer = useQualityDrawer();
  const value = (
    <DataQualityValue
      quality={quality ?? undefined}
      scored={scored && quality !== null}
    />
  );
  if (!drawer || !scored || !quality || quality.status === "not_assessed")
    return value;
  const open = drawer.openIds.has(rowId);
  return (
    <button
      type="button"
      data-quality-drawer-toggle
      aria-expanded={open}
      aria-label={`${open ? "Hide" : "Show"} quality breakdown`}
      className="inline-flex min-w-0 items-center gap-0.5 rounded-sm hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-ring"
      onClick={(event) => {
        event.stopPropagation();
        drawer.toggle(rowId);
      }}
    >
      {value}
      <CaretDownIcon
        aria-hidden
        className={cn(
          "size-3 shrink-0 text-muted-foreground transition-transform duration-150",
          !open && "-rotate-90",
        )}
      />
    </button>
  );
}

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
