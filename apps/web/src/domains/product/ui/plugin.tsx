import { productFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/product";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  type ProductShortcode,
  productShortcode,
  vendorShortcode,
} from "@cubby/schemas/identifiers";
import { productArtistRefOut } from "@cubby/schemas/product-read-fields";
import { lazy, Suspense, useState } from "react";
import type { z } from "zod";

import { receiptInvestigationActions } from "~/domains/browser-companion/ui/receipt-investigation";
import { ProductColorField } from "~/domains/color/ui/product-color-field";
import { ProductOwnerEditor } from "~/domains/inventory/ui/product-owner-editor";
import {
  collectionAction,
  detailSlot,
  headerAction,
  listSlotsFrom,
  named,
} from "~/domains/plugin-helpers";
import { createUnitMappingsColumn } from "~/domains/units/ui/unit-mappings-column";
import {
  PRODUCT_CATEGORY_ACTION_READ_FIELDS,
  PRODUCT_DISCARD_READ_FIELDS,
} from "~/entity/actions/action-read-fields";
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
import {
  captureRequest,
  expenseCaptureRequest,
} from "~/entity/editing/editor-requests";
import { EntityEditDialog } from "~/entity/editing/entity-edit-dialog";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { implemented } from "~/entity/presentation-coverage";

import {
  ProductArtistsDialog,
  ProductArtistsField,
} from "./product-artists-editor";
import { productMedia } from "./product-editor-media";
import {
  rowCategoryFeature,
  useRowCategoryFeature,
} from "./product-row-feature";
import { SizeLabel } from "./size-label";

const productDetailOut = productFieldEnvelopeSchemas.detail;
const productListItemOut = productFieldEnvelopeSchemas.list;

const ProductExternalIdsField = lazy(() =>
  named(import("./product-editor-fields"), "ProductExternalIdsField"),
);
const ProductLabelNutritionField = lazy(() =>
  named(import("./product-editor-fields"), "ProductLabelNutritionField"),
);
const ProductSizeField = lazy(() =>
  named(import("./size-label"), "ProductSizeField"),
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
const SameItemAsDialog = lazy(() =>
  named(import("./product-group-table"), "SameItemAsDialog"),
);
const productList = listSlotsFrom(() =>
  import("./catalog/product-catalog-slot").then((m) => m.productListSlots),
);

const addToInventory = lazyEntityActionModule(
  () => import("./add-to-inventory-action"),
);

const singleRow = (rows: readonly EntityActionRow[]) =>
  rows.length === 1 ? rows[0] : undefined;

function brandIdOfRow(
  row: EntityActionRow,
): z.infer<typeof vendorShortcode> | null {
  if (!("fields" in row) || !row.fields || typeof row.fields !== "object") {
    return null;
  }
  const parsed = productDetailOut.shape.fields.shape.brandId.safeParse(
    (row.fields as Record<string, unknown>).brandId,
  );
  return parsed.success ? (fieldValueOf(parsed.data) ?? null) : null;
}

function useSameItemAsAction(): EntityActionHandles {
  const [target, setTarget] = useState<{
    id: z.infer<typeof productShortcode>;
    name: string;
    brandId: z.infer<typeof vendorShortcode>;
  } | null>(null);

  const stage = (row: EntityActionRow) => {
    const parsedId = productShortcode.safeParse(row.id);
    const brandId = brandIdOfRow(row);
    if (!parsedId.success || !brandId) return false;
    const rawName =
      typeof row.name === "string" && row.name.trim()
        ? row.name
        : parsedId.data;
    setTarget({ id: parsedId.data, name: rawName, brandId });
    return true;
  };

  return {
    availability: ({ rows }: EntityActionResolutionContext) => {
      const row = singleRow(rows);
      return row && brandIdOfRow(row)
        ? { status: "available" }
        : { status: "hidden" };
    },
    run: async (rows) => {
      const row = singleRow(rows);
      return { success: row !== undefined && stage(row) };
    },
    rowMenuItem: (row) =>
      brandIdOfRow(row) ? (
        <VerbMenuItem
          verb="groupWithProduct"
          onSelect={(event) => {
            event.stopPropagation();
            stage(row);
          }}
        />
      ) : null,
    dialog: target !== null && (
      <Suspense fallback={null}>
        <SameItemAsDialog
          open
          onOpenChange={(open) => {
            if (!open) setTarget(null);
          }}
          productId={target.id}
          productName={target.name}
          brandId={target.brandId}
        />
      </Suspense>
    ),
  };
}

/** Music, or anything that already names an artist. */
const takesArtists = (
  row: EntityActionRow,
  feature: ReturnType<typeof rowCategoryFeature>,
) =>
  feature === "music" ||
  ("linkedArtists" in row &&
    Array.isArray(row.linkedArtists) &&
    row.linkedArtists.length > 0);

function LinkArtistsMenuItem({
  row,
  onSelect,
}: {
  row: EntityActionRow;
  onSelect: () => void;
}) {
  const { feature } = useRowCategoryFeature(row);
  if (!takesArtists(row, feature)) return null;
  return (
    <VerbMenuItem
      verb="linkArtists"
      onSelect={(event) => {
        event.stopPropagation();
        onSelect();
      }}
    />
  );
}

function useLinkArtistsAction(): EntityActionHandles {
  const [target, setTarget] = useState<{
    id: z.infer<typeof productShortcode>;
    name: string;
    initialArtists?: z.infer<typeof productArtistRefOut>[];
  } | null>(null);

  const stage = (row: EntityActionRow) => {
    const parsedId = productShortcode.safeParse(row.id);
    if (!parsedId.success) return false;
    const rawName =
      typeof row.name === "string" && row.name.trim()
        ? row.name
        : parsedId.data;
    const parsedArtists = productArtistRefOut
      .array()
      .safeParse("linkedArtists" in row ? row.linkedArtists : undefined);
    setTarget({
      id: parsedId.data,
      name: rawName,
      initialArtists: parsedArtists.success ? parsedArtists.data : undefined,
    });
    return true;
  };

  return {
    availability: ({ rows }: EntityActionResolutionContext) => {
      const row = singleRow(rows);
      return row && takesArtists(row, rowCategoryFeature(row))
        ? { status: "available" }
        : { status: "hidden" };
    },
    run: async (rows) => {
      const row = singleRow(rows);
      return { success: row !== undefined && stage(row) };
    },
    rowMenuItem: (row) => (
      <LinkArtistsMenuItem row={row} onSelect={() => stage(row)} />
    ),
    dialog: target !== null && (
      <ProductArtistsDialog
        open
        onOpenChange={(open) => {
          if (!open) setTarget(null);
        }}
        productId={target.id}
        productName={target.name}
        initialArtists={target.initialArtists}
      />
    ),
  };
}

/** "Record sale" is a disposition expense capture seeded with the product. */
function useRecordSaleAction(): EntityActionHandles {
  const [productId, setProductId] = useState<ProductShortcode | null>(null);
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
          productId,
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

function hasFoodDetails(product: z.infer<typeof productDetailOut>) {
  return (
    fieldValueOf(product.fields.categoryFeature) === "food" ||
    !!product.ingredient ||
    !!product.labelNutrition ||
    !!fieldValueOf(product.fields.food)
  );
}

export const plugin = defineEntityWebPlugin("product")({
  detailSlots: {
    "product-group": implemented({
      component: lazy(() =>
        named(import("./product-group-table"), "ProductGroupSlot"),
      ),
      untitled: true,
    }),
    ownership: implemented({
      component: lazy(() =>
        named(import("./product-runs"), "ProductOwnershipEvidence"),
      ),
      headerAction: lazy(() =>
        named(import("./product-runs"), "ProductOwnershipSummary"),
      ),
    }),
    prices: implemented({
      component: lazy(() => named(import("./slots"), "ProductPrices")),
      create: ({ id }) => captureRequest("price", { productId: id }),
    }),
    nutrition: detailSlot(
      () => named(import("./slots"), "ProductNutrition"),
      hasFoodDetails,
    ),
    "unit-mappings": detailSlot(
      () => named(import("./slots"), "ProductUnitMappings"),
      (product) => product.unitMappings.length > 0 || hasFoodDetails(product),
    ),
    "recipe-appearances": detailSlot(
      () => named(import("./slots"), "ProductRecipeAppearances"),
      (product) => product.ingredient !== null,
    ),
  },
  listSlots: {
    catalog: productList("catalog"),
    versions: productList("versions"),
  },
  collectionActions: {
    reviewLabelNutrition: collectionAction<"product">(() =>
      named(import("./slots"), "ReviewLabelNutritionAction"),
    ),
  },
  headerAction: headerAction<"product">(() =>
    named(
      import("~/domains/wishlist-item/ui/product-wishlist-toggle"),
      "ProductHeaderActions",
    ),
  ),
  fieldEditors: { owners: ProductOwnerEditor },
  detailFieldRenderers: {
    "product-cost": implemented(productDetailFields["product-cost"]),
    "product-id": implemented(productDetailFields["product-id"]),
    "product-category": implemented(productDetailFields["product-category"]),
    "product-size": implemented((product) => {
      const trimmed = product.size?.trim();
      return trimmed
        ? {
            filterAction: null,
            value: <SizeLabel value={trimmed} />,
          }
        : { value: undefined };
    }),
    // A product can keep its own shade without naming a color.
    "product-color": implemented((product) =>
      product.color ||
      fieldValueOf(product.fields.colorFamily) ||
      product.colorSwatchHex
        ? {
            filterAction: null,
            value: (
              <ProductColorField
                productId={product.id}
                productName={product.name}
                name={product.color}
              />
            ),
          }
        : { value: undefined },
    ),
    "product-artists": implemented((product) => {
      const linkedArtists = product.linkedArtists ?? [];
      const categoryFeature = fieldValueOf(product.fields.categoryFeature);
      if (linkedArtists.length === 0 && categoryFeature !== "music") {
        return { hidden: true, value: undefined };
      }
      return {
        filterAction: null,
        value: (
          <ProductArtistsField
            productId={product.id}
            productName={product.name}
            linkedArtists={linkedArtists}
          />
        ),
      };
    }),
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
    "product-size": implemented(ProductSizeField),
    "upc-lookup": implemented(ProductBarcodeField),
    "usda-food": implemented(ProductUsdaFoodField),
    "product-tags": implemented(ProductTagsField),
  },
  editorMedia: productMedia,
  unitMappingsColumn: createUnitMappingsColumn,
  createFromTerm: async (...args) =>
    (await import("./create-from-product-term")).createFromProductTerm(...args),
  entityActions: [
    ...receiptInvestigationActions("product"),
    defineEntityAction({
      verb: "addToInventory",
      readFields: PRODUCT_CATEGORY_ACTION_READ_FIELDS,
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
      verb: "groupWithProduct",
      entities: ["product"],
      arity: "single",
      surfaces: ["detail"],
      placement: { detail: "overflow" },
      group: "lifecycle",
      priority: 35,
      use: useSameItemAsAction,
    }),
    defineEntityAction({
      verb: "linkArtists",
      readFields: PRODUCT_CATEGORY_ACTION_READ_FIELDS,
      entities: ["product"],
      arity: "single",
      surfaces: ["row", "inspector", "detail"],
      group: "lifecycle",
      priority: 40,
      use: useLinkArtistsAction,
    }),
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
