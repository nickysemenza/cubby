import { dataQuality, scoredEntities } from "@cubby/schemas/data-quality";
import type { Entity } from "@cubby/schemas/entity";
import { entityKeys } from "@cubby/schemas/entity-roster";
import { mapRecord } from "@cubby/schemas/values/record";
import type { QueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { readRecordField } from "~/entity/entity-references";
import { WhyValue } from "~/entity/fields/explanation/why-value";
import { fieldResolutionFor } from "~/entity/fields/field-resolution";
import { getEntityWebPlugin } from "~/entity/plugin-registry";
import {
  createCubbyColumnCollection,
  type CubbyColumnCollection,
  type CubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { VerifiedIcon } from "~/ui/icons/verified.gen";
import { LazyTooltip } from "~/ui/primitives/tooltip";

import {
  implemented,
  type PresentationCoverage,
} from "../presentation-coverage";
import { DataQualityValue } from "./data-quality-value";
import type { ListRenderer } from "./list-renderer-types";
import { progressListRenderer } from "./list-renderers/generic-progress";
import { stateListRenderer } from "./list-renderers/generic-state";
import { QualityGlance } from "./quality-glance";

/**
 * The one `dataQuality` column every scored entity shares: the 0–100 score,
 * its per-check bar and the points still held back, in its condition tone.
 * Its id is also the sort field: ascending is the worklist (unresolved
 * defects first, then the lowest score), matching the server's order. Resting
 * on the cell peeks at the row's own facts; selecting it opens the inspector.
 */

const recordId = z.object({ id: z.string() });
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
  entity: Entity,
  helper: CubbyColumnHelper<TRow>,
  scored = true,
): CubbyColumnCollection<TRow> =>
  createCubbyColumnCollection<TRow>((add) => {
    const qualityOf = (row: TRow) =>
      readRecordField(row, "dataQuality", qualityRow.shape.dataQuality);
    /**
     * The server's `ORDER BY dataQuality` key for one direction
     * (`qualitySortKeySql`): asc is defects first, then the lowest score;
     * desc is the highest score first, a defect after its equal. Null (no
     * score) sorts last either way.
     */
    const sortKeyOf = (row: TRow, desc: boolean) => {
      const quality = qualityOf(row);
      if (!quality || quality.status === "not_assessed") return null;
      const defect = quality.status === "defect";
      const score = quality.score ?? null;
      if (desc) return score === null ? null : score * 2 + (defect ? 0 : 1);
      if (defect) return score ?? 101;
      return score === null ? null : 200 + score;
    };
    add(
      // The cell value is the score; `sortFn` ranks rows the server's way,
      // a not-assessed row last in both directions (`NULLS LAST`).
      helper.accessor((row) => qualityOf(row)?.score ?? undefined, {
        id: "dataQuality",
        header: () => (
          <span className="inline-flex items-center" title="Data quality">
            <VerifiedIcon
              className="size-3.5 text-muted-foreground"
              aria-hidden="true"
            />
            <span className="sr-only">Quality</span>
          </span>
        ),
        enableSorting: scored,
        sortDescFirst: false,
        sortFn: (left, right, columnId) => {
          const desc = left.table.getColumn(columnId)?.getIsSorted() === "desc";
          const a = sortKeyOf(left.original, desc);
          const b = sortKeyOf(right.original, desc);
          if (a === null || b === null) {
            if (a === b) return 0;
            // The table negates a desc result; pre-flip so null stays last.
            return (a === null ? 1 : -1) * (desc ? -1 : 1);
          }
          return a - b;
        },
        meta: attachCubbyColumnMeta<TRow>({
          menuLabel: "Quality",
          className: "w-28",
        }),
        cell: (info) => (
          <QualityCell
            entity={entity}
            record={info.row.original}
            quality={qualityOf(info.row.original)}
            scored={scored}
          />
        ),
      }),
    );
  });

/** The score; a scored record's opens the checks behind it. */
function QualityCell({
  entity,
  record,
  quality,
  scored,
}: {
  entity: Entity;
  record: object;
  quality: z.infer<typeof qualityRow.shape.dataQuality> | undefined;
  scored: boolean;
}) {
  const id = recordId.safeParse(record).data?.id;
  if (!id || !scored || !quality || quality.status === "not_assessed")
    return (
      <DataQualityValue
        quality={quality ?? undefined}
        scored={scored && quality !== null}
      />
    );
  return (
    <LazyTooltip
      hideArrow
      side="bottom"
      openDelay={250}
      className="w-96 max-w-[calc(100vw-2rem)] border border-border bg-sheet p-3 text-foreground"
      content={() => (
        <QualityGlance
          entity={entity}
          quality={quality}
          record={record}
          hint="Select to inspect every check"
        />
      )}
    >
      <span className="inline-flex min-w-0">
        <WhyValue
          entity={entity}
          id={id}
          field="dataQuality"
          label="Quality"
          surface="list"
          resolution={fieldResolutionFor(record, "dataQuality")}
          trigger={<DataQualityValue quality={quality} tooltip={false} />}
          triggerClassName="inline-flex min-w-0 items-center rounded-sm hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-ring"
        />
      </span>
    </LazyTooltip>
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
      createDataQualityColumn(entity, helper, scoredEntitySet.has(entity)),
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
    return createDataQualityColumn(entity, helper, scoredEntitySet.has(entity));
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
