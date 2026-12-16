import { productListItemOut } from "@cubby/schemas/entities/product";
import { productShortcode } from "@cubby/schemas/identifiers";
import { lazy, Suspense, useState } from "react";
import type { z } from "zod";

import {
  collectionAction,
  detailSlot,
  headerAction,
  named,
} from "~/domains/plugin-helpers";
import { createUnitMappingsColumn } from "~/domains/units/ui/unit-mappings-column";
import { PRODUCT_DISCARD_READ_FIELDS } from "~/entity/actions/action-read-fields";
import { VerbMenuItem } from "~/entity/actions/action-verb-ui";
import {
  defineEntityAction,
  lazyEntityActionModule,
} from "~/entity/actions/entity-action-definition";
import type {
  EntityActionHandles,
  EntityActionResolutionContext,
  EntityActionRow,
} from "~/entity/actions/entity-actions";
import { productRosterEntityActionDefinitions } from "~/entity/actions/product-roster-entity-actions";
import { productDetailFields } from "~/entity/display/detail-field-renderers/product";
import { productListRenderers } from "~/entity/display/list-renderers/product";
import { expenseCaptureRequest } from "~/entity/editing/editor-requests";
import { EntityEditDialog } from "~/entity/editing/entity-edit-dialog";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { implemented } from "~/entity/presentation-coverage";

import { productMedia } from "./product-editor-media";

const ProductExternalIdsField = lazy(() =>
  named(import("./product-editor-fields"), "ProductExternalIdsField"),
);
const ProductLabelNutritionField = lazy(() =>
  named(import("./product-editor-fields"), "ProductLabelNutritionField"),
);
const ProductTagsField = lazy(() =>
  named(import("./product-editor-fields"), "ProductTagsField"),
);
const ProductBarcodeField = lazy(() =>
  named(import("./product-editor-fields"), "ProductBarcodeField"),
);
const ProductUsdaFoodField = lazy(() =>
  named(import("./product-editor-fields"), "ProductUsdaFoodField"),
);
const ProductDiscardDialog = lazy(() =>
  named(import("./product-discard-dialog"), "ProductDiscardDialog"),
);

const addToInventory = lazyEntityActionModule(
  () => import("./add-to-inventory-action"),
);

const singleRow = (rows: readonly EntityActionRow[]) =>
  rows.length === 1 ? rows[0] : undefined;

/** "Record sale" is a disposition expense capture seeded with the product. */
function useRecordSaleAction(): EntityActionHandles {
  const [productId, setProductId] = useState<string | null>(null);
  const stage = (row: EntityActionRow) => {
    const parsed = productShortcode.safeParse(row.id);
    if (parsed.success) setProductId(parsed.data);
    return parsed.success;
  };
  return {
    run: async (rows) => {
      const row = singleRow(rows);
      return { success: row !== undefined && stage(row) };
    },
    rowMenuItem: (row) => (
      <VerbMenuItem
        verb="recordSale"
        onSelect={(event) => {
          event.stopPropagation();
          stage(row);
        }}
      />
    ),
    dialog: productId !== null && (
      <EntityEditDialog
        open
        onOpenChange={(open) => {
          if (!open) setProductId(null);
        }}
        request={expenseCaptureRequest({
          // SAFETY: parsed by `productShortcode` when staged.
          productId: productId as never,
          disposition: true,
        })}
      />
    ),
  };
}

const discardableProduct = productListItemOut.pick({
  id: true,
  name: true,
  inventoryEntry: true,
});
type DiscardableProduct = z.infer<typeof discardableProduct>;

function useDiscardProductAction(): EntityActionHandles {
  const [product, setProduct] = useState<DiscardableProduct | null>(null);
  const parse = (row: EntityActionRow) => {
    const parsed = discardableProduct.safeParse(row);
    return parsed.success ? parsed.data : null;
  };
  return {
    run: async (rows) => {
      const row = singleRow(rows);
      const parsed = row ? parse(row) : null;
      if (parsed) setProduct(parsed);
      return { success: parsed !== null };
    },
    availability: ({ rows }: EntityActionResolutionContext) => {
      const row = singleRow(rows);
      return row && parse(row) ? { status: "available" } : { status: "hidden" };
    },
    rowMenuItem: (row) => {
      const parsed = parse(row);
      if (!parsed) return null;
      return (
        <VerbMenuItem
          verb="discard"
          onSelect={(event) => {
            event.stopPropagation();
            setProduct(parsed);
          }}
        />
      );
    },
    dialog: product !== null && (
      <Suspense fallback={null}>
        <ProductDiscardDialog
          open
          onOpenChange={(open) => {
            if (!open) setProduct(null);
          }}
          product={product}
        />
      </Suspense>
    ),
  };
}

export const plugin = defineEntityWebPlugin("product")({
  detailSlots: {
    ownership: detailSlot(() =>
      named(import("./product-runs"), "ProductOwnershipEvidence"),
    ),
    nutrition: detailSlot(() => named(import("./slots"), "ProductNutrition")),
    "unit-mappings": detailSlot(() =>
      named(import("./slots"), "ProductUnitMappings"),
    ),
    cookbooks: detailSlot(
      () => named(import("./slots"), "ProductCookbooks"),
      (product) => product.cookbooks.length > 0,
    ),
    "recipe-appearances": detailSlot(
      () => named(import("./slots"), "ProductRecipeAppearances"),
      (product) => product.ingredient !== null,
    ),
    labels: detailSlot(() => named(import("./slots"), "ProductLabels")),
    runs: detailSlot(() => named(import("./product-runs"), "ProductRuns")),
  },
  collectionActions: {
    reviewLabelNutrition: collectionAction<"product">(() =>
      named(import("./slots"), "ReviewLabelNutritionAction"),
    ),
  },
  headerAction: headerAction<"product">(() =>
    named(
      import("~/domains/browser-companion/ui/chrome-actions"),
      "ProductChromeRefreshAction",
    ),
  ),
  detailFieldRenderers: {
    "product-cost": implemented(productDetailFields["product-cost"]),
    "product-id": implemented(productDetailFields["product-id"]),
    "product-category": implemented(productDetailFields["product-category"]),
    "product-primary-gtin": implemented(
      productDetailFields["product-primary-gtin"],
    ),
    "product-fdc-id": implemented(productDetailFields["product-fdc-id"]),
    "product-ingredient": implemented(
      productDetailFields["product-ingredient"],
    ),
    "product-external-ids": implemented(
      productDetailFields["product-external-ids"],
    ),
    "product-tags": implemented(productDetailFields["product-tags"]),
  },
  listRenderers: {
    "tag-links": implemented(productListRenderers["tag-links"]),
    "usda-food-link": implemented(productListRenderers["usda-food-link"]),
  },
  controlRenderers: {
    "label-nutrition": implemented(ProductLabelNutritionField),
    "external-ids": implemented(ProductExternalIdsField),
    "upc-lookup": implemented(ProductBarcodeField),
    "usda-food": implemented(ProductUsdaFoodField),
    "product-tags": implemented(ProductTagsField),
  },
  editorMedia: productMedia,
  unitMappingsColumn: createUnitMappingsColumn,
  createFromTerm: async (...args) =>
    (await import("./create-from-product-term")).createFromProductTerm(...args),
  entityActions: [
    defineEntityAction({
      verb: "addToInventory",
      entities: ["product"],
      arity: "both",
      preserveSelection: true,
      group: "primary",
      priority: 100,
      surfaces: ["row", "selection", "inspector", "detail", "palette-quick"],
      ...addToInventory((m) => m.useAddToInventoryAction),
    }),
    ...productRosterEntityActionDefinitions,
    defineEntityAction({
      verb: "recordSale",
      entities: ["product"],
      arity: "single",
      surfaces: ["row", "inspector", "detail"],
      group: "lifecycle",
      priority: 50,
      use: useRecordSaleAction,
    }),
    defineEntityAction({
      id: "discard-product",
      readFields: PRODUCT_DISCARD_READ_FIELDS,
      verb: "discard",
      entities: ["product"],
      arity: "single",
      surfaces: ["row", "inspector", "detail"],
      group: "lifecycle",
      priority: 60,
      use: useDiscardProductAction,
    }),
  ],
});
