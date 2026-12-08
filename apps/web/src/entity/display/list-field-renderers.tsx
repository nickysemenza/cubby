import { scoredEntities } from "@cubby/schemas/data-quality";
import { dataQuality } from "@cubby/schemas/data-quality";
import type { Entity } from "@cubby/schemas/entity";
import type { ListRendererId } from "@cubby/schemas/entity-manifest";
import { entityKeys } from "@cubby/schemas/entity-roster";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { spendingCategorySummarySchema } from "@cubby/schemas/spending-classification";
import type { FoodSummaryWithLinkedProducts } from "@cubby/schemas/usda";
import { mapRecord } from "@cubby/shared";
import { SealCheckIcon } from "@phosphor-icons/react/dist/csr/SealCheck";
import type { QueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { readRecordField } from "~/entity/entity-references";
import { featureRegistry } from "~/entity/feature-registry";
import type { ListEntity } from "~/entity/model/list-contracts";
import {
  RecipeSourceLink,
  sourceLabel,
} from "~/entity/presentation/recipe-source";
import { declaredColumnExplanation } from "~/entity/table/column-explanation";
import { createImageColumn } from "~/entity/table/column-helpers";
import {
  createCubbyColumnCollection,
  type CubbyColumnCollection,
  type CubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { NoneValue } from "~/ui/primitives/none-value";

import {
  implemented,
  type PresentationCoverage,
} from "../presentation-coverage";
import { DataQualityValue } from "./data-quality-value";
import { SpendingCategorySummaryValue } from "./detail-field-renderers/spending-category-summary";
import type { ListRenderer } from "./list-renderer-types";
import { emailListRenderers } from "./list-renderers/email";
import { progressListRenderer } from "./list-renderers/generic-progress";
import { stateListRenderer } from "./list-renderers/generic-state";
import { mealListRenderers } from "./list-renderers/meal";
import { productListRenderers } from "./list-renderers/product";
import { projectListRenderers } from "./list-renderers/project";
import { recipeListRenderers } from "./list-renderers/recipe";
import { runListRenderers } from "./list-renderers/run";

/**
 * Entities outside the kernel list roster whose renderers still meet a row
 * the manifest list does not type: the external USDA catalog.
 */
type ClientListRows = {
  "usda-food": FoodSummaryWithLinkedProducts;
};

type ClientListRenderer<TRow extends object> = (
  helper: CubbyColumnHelper<TRow>,
) => CubbyColumnCollection<TRow>;

// Ranges over every entity, not just `ListEntity`: an entity with no generic
// list read (usda-food) still carries a disposition for each renderer id.
/**
 * Renderers every entity carries; the runtime supplies them, not a module
 * (`SHARED_LIST_RENDERERS` in native coverage, plus Quality).
 */
type SharedListRendererId = "data-quality" | "state" | "progress";

type ListRendererEntity = {
  [E in Entity]: Exclude<ListRendererId<E>, SharedListRendererId> extends never
    ? never
    : E;
}[Entity];

type EntityListRendererCoverage<E extends ListRendererEntity> = Readonly<
  Record<
    Exclude<ListRendererId<E>, SharedListRendererId>,
    E extends ListEntity
      ? PresentationCoverage<ListRenderer<E>>
      : E extends keyof ClientListRows
        ? PresentationCoverage<ClientListRenderer<ClientListRows[E]>>
        : PresentationCoverage<never>
  >
>;

const recipeSourceRenderer: ListRenderer<"recipe"> = (helper) =>
  createCubbyColumnCollection((add) => {
    add(
      helper.accessor(
        (row) => {
          const effectiveRowSource = fieldValueOf(row.fields.source);
          return effectiveRowSource;
        },
        {
          id: "source",
          header: "Source",
          meta: {
            className: "w-44",
          },
          cell: (info) => {
            const source = fieldValueOf(info.row.original.fields.source);
            if (!sourceLabel(source)) return <NoneValue />;
            return (
              <RecipeSourceLink
                source={source}
                text="host"
                onClick={(event) => event.stopPropagation()}
              />
            );
          },
        },
      ),
    );
  });

/**
 * The one `dataQuality` column every scored entity shares: how much is missing,
 * in its condition tone. Its id is also the sort field, so the
 * column header sorts by what is missing (asc = most missing first — the worklist).
 */
// Only the cell's status and gaps: the Work queue's rows carry no more.
const qualityRow = z.object({
  dataQuality: dataQuality.pick({ status: true, gaps: true }).nullish(),
});
export const createDataQualityColumn = <TRow extends object>(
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

/**
 * The image entity's own thumbnail: a row IS an image, shown only once its
 * file has finished uploading (an upload in flight has nothing to render).
 */
const uploadedImageRenderer: ListRenderer<"image"> = (helper, queryClient) =>
  createCubbyColumnCollection((add) => {
    add(
      createImageColumn(helper, {
        id: "images",
        entity: "image",
        explanation: declaredColumnExplanation(queryClient, "image", "images"),
        provenance: null,
        getImages: (row) => {
          const url = fieldValueOf(row.fields.url);
          return row.status === "UPLOADED" && url
            ? [{ id: row.id, url, filename: row.filename }]
            : [];
        },
      }),
    );
  });

const categorySummaryRenderer = <TRow extends object>(
  helper: CubbyColumnHelper<TRow>,
): CubbyColumnCollection<TRow> =>
  createCubbyColumnCollection<TRow>((add) => {
    add(
      helper.accessor(
        (row) =>
          readRecordField(
            row,
            "spendingCategorySummary",
            spendingCategorySummarySchema.nullish(),
          ),
        {
          id: "spendingCategorySummary",
          header: "Expense categories",
          enableSorting: false,
          meta: { className: "w-40" },
          cell: (info) => {
            const summary = readRecordField(
              info.row.original,
              "spendingCategorySummary",
              spendingCategorySummarySchema.nullish(),
            );
            return summary ? (
              <SpendingCategorySummaryValue summary={summary} compact />
            ) : (
              <NoneValue />
            );
          },
        },
      ),
    );
  });

const buildListRendererCoverage = () => {
  const {
    financialTransaction: financialTransactionListRenderers,
    location: locationListRenderers,
    purchase: purchaseListRenderers,
  } = featureRegistry().listRenderers;
  return {
    recipe: {
      "recipe-source": implemented(recipeSourceRenderer),
      "estimate-cost": implemented(recipeListRenderers["estimate-cost"]),
      "estimate-kcal": implemented(recipeListRenderers["estimate-kcal"]),
    },
    product: {
      "tag-links": implemented(productListRenderers["tag-links"]),
      "usda-food-link": implemented(productListRenderers["usda-food-link"]),
    },
    purchase: {
      "spending-category-summary": implemented<ListRenderer<"purchase">>(
        (helper) => categorySummaryRenderer(helper),
      ),
      "vendor-cell": implemented(purchaseListRenderers["vendor-cell"]),
      "order-link": implemented(purchaseListRenderers["order-link"]),
      "financial-settlement": implemented(
        purchaseListRenderers["financial-settlement"],
      ),
      "reconciliation-status": implemented(
        purchaseListRenderers["reconciliation-status"],
      ),
    },
    // pantry and garden entities
    image: {
      "uploaded-image": implemented(uploadedImageRenderer),
    },
    location: {
      "product-link": implemented(locationListRenderers["product-link"]),
      "valuation-summary": implemented(
        locationListRenderers["valuation-summary"],
      ),
    },
    meal: {
      "recipe-links": implemented(mealListRenderers["recipe-links"]),
    },
    // finance and project entities
    project: {
      "task-progress": implemented(projectListRenderers["task-progress"]),
    },
    financialTransaction: {
      "possible-vendor": implemented(
        financialTransactionListRenderers["possible-vendor"],
      ),
      "spending-category-summary": implemented<
        ListRenderer<"financialTransaction">
      >((helper) => categorySummaryRenderer(helper)),
    },
    email: {
      "purchase-links": implemented(emailListRenderers["purchase-links"]),
    },
    run: {
      "run-ai-cost": implemented(runListRenderers["run-ai-cost"]),
    },
  } satisfies {
    [E in ListRendererEntity]: EntityListRendererCoverage<E>;
  };
};

const buildEffectiveListRendererCoverage = () => {
  const custom = buildListRendererCoverage();
  const scored = new Set<string>(scoredEntities);
  return mapRecord(entityKeys, (entity) => ({
    "data-quality": implemented((helper: CubbyColumnHelper<object>) =>
      createDataQualityColumn(helper, scored.has(entity)),
    ),
    state: implemented(stateListRenderer(entity)),
    progress: implemented(progressListRenderer(entity)),
    ...Object.entries(custom).find(([key]) => key === entity)?.[1],
  }));
};

let listCoverage:
  | ReturnType<typeof buildEffectiveListRendererCoverage>
  | undefined;

/** Shared quality rendering plus only the declared domain renderer overrides. */
export const listRendererCoverage = () =>
  (listCoverage ??= buildEffectiveListRendererCoverage());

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
  const entry = Object.entries(listRendererCoverage()).find(
    ([key]) => key === entity,
  )?.[1];
  const disposition:
    | PresentationCoverage<
        | ListRenderer<ListEntity>
        | ClientListRenderer<FoodSummaryWithLinkedProducts>
      >
    | undefined =
    entry === undefined
      ? undefined
      : Object.entries(entry).find(([key]) => key === renderer)?.[1];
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
