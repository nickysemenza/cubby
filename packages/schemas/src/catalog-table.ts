import { z } from "zod";

import { colorFamilyShade, productColorFact } from "./color";
import {
  productCategoryShortcode,
  productShortcode,
  runShortcode,
} from "./identifier-fields";
import { productGroupUnitPrice } from "./product-group";
import { productPurchased } from "./product-purchased";

/** Column kinds the catalog reader uses for alignment and numeric sorting. */
const catalogColumnKind = z.enum([
  "text",
  "number",
  "length",
  "mass",
  "volume",
  "count",
]);
export type CatalogColumnKind = z.infer<typeof catalogColumnKind>;

export const catalogTableColumnSchema = z.object({
  key: z.string().min(1).max(40),
  label: z.string().min(1).max(40),
  kind: catalogColumnKind,
});
export type CatalogTableColumn = z.infer<typeof catalogTableColumnSchema>;

export const catalogCellsSchema = z.record(
  z.string(),
  z.object({
    value: z.string().min(1),
    from: z.enum(["name", "size", "color", "attributes"]),
  }),
);
export type CatalogCells = z.infer<typeof catalogCellsSchema>;

const count = z.number().int().nonnegative();
const namedProduct = z.object({ id: productShortcode, name: z.string() });

export const productCatalogInputSchema = z.object({
  categoryId: productCategoryShortcode,
  /** Request table columns in place of product rows. */
  groupingScope: z.enum(["category", "subtree"]).optional(),
});

const catalogSpecCellOutSchema = z.object({
  text: z.string().nullable(),
  sortValue: z.number().nullable(),
  /** Canonical filter chip label for this cell when its column is filterable, else null. */
  filterOption: z.string().nullable(),
});

const catalogFilterColumnOutSchema = z.object({
  key: z.string(),
  label: z.string(),
  options: z.array(z.string()),
});
export type CatalogFilterColumnOut = z.infer<
  typeof catalogFilterColumnOutSchema
>;

const pricePosition = z.enum(["Low", "High"]);

const catalogRowOutSchema = z.object({
  id: productShortcode,
  name: z.string(),
  brand: z.string().nullable(),
  /** The product's color; null when it states none. */
  color: productColorFact.nullable(),
  /** Surface finish, such as Matte or Satin; null when it states none. */
  finish: z.string().nullable(),
  size: z.string().nullable(),
  sizeSortValue: z.number().nullable(),
  /** Last paid price in USD dollars, or null when unknown. */
  lastPrice: z.number().nullable(),
  lastPriceDate: z.iso.date().nullable(),
  lastPricePosition: pricePosition.optional(),
  unitPrice: productGroupUnitPrice.optional(),
  unitPricePosition: pricePosition.optional(),
  purchased: productPurchased.optional(),
  onHandUnits: z.number().nullable(),
  /** Stock as recorded, such as `1 oz`. */
  onHandUnitsLabel: z.string().nullish(),
  photoUrl: z.string().nullable(),
  specs: z.record(z.string(), catalogSpecCellOutSchema),
  group: z.object({ id: z.string(), title: z.string() }).nullable(),
});
export type CatalogRowOut = z.infer<typeof catalogRowOutSchema>;

const catalogTableSectionOutSchema = z.object({
  id: z.string(),
  title: z.string(),
  /** True when the generic Size column is shown alongside `specColumns`. */
  showSizeColumn: z.boolean(),
  /** True when the built-in Color column is shown; it also allows grouping by color. */
  showColorColumn: z.boolean(),
  showFinishColumn: z.boolean(),
  /** Families to filter by, matching any of a row's `color.families`. Empty when filtering would not help. */
  colorFilter: z.array(colorFamilyShade),
  /** Exact size labels to filter by, sorted naturally without converting scales. Empty when filtering would not help. */
  sizeFilter: z.array(z.string()),
  specColumns: z.array(
    catalogTableColumnSchema.extend({ align: z.enum(["start", "end"]) }),
  ),
  /** Server-resolved filter chip columns (2–12 merged values, tables with >= 8 rows). */
  filterColumns: z.array(catalogFilterColumnOutSchema),
  rows: z.array(catalogRowOutSchema),
});
export type CatalogTableSectionOut = z.infer<
  typeof catalogTableSectionOutSchema
>;

export const catalogGroupingTableSchema = z.object({
  title: z.string(),
  categoryName: z.string(),
  columns: z.array(catalogTableColumnSchema),
});
export type CatalogGroupingTable = z.infer<typeof catalogGroupingTableSchema>;

export const productCatalogOutSchema = z.object({
  categoryId: productCategoryShortcode,
  categoryName: z.string(),
  productCount: count,
  tables: z.array(catalogTableSectionOutSchema),
  groupingTables: z.array(catalogGroupingTableSchema).optional(),
});
export type ProductCatalogOut = z.infer<typeof productCatalogOutSchema>;

/** Maximum cover photos returned per category on Catalog home. */
export const CATALOG_HOME_MAX_COVERS = 4;

const homeNodeBase = z.object({
  id: productCategoryShortcode,
  name: z.string(),
  emoji: z.string().nullable(),
  parentId: productCategoryShortcode.nullable(),
  groupOnly: z.boolean(),
  directProductCount: count,
  productCount: count,
  tableTitles: z.array(z.string()),
  coverUrls: z.array(z.string()),
});
const homeLeaf = homeNodeBase.extend({
  children: z.array(homeNodeBase).max(0),
});
const homeChild = homeNodeBase.extend({ children: z.array(homeLeaf) });
const catalogHomeCategorySchema = homeNodeBase.extend({
  children: z.array(homeChild),
});
export type CatalogHomeCategory = z.infer<typeof catalogHomeCategorySchema>;

export const productCatalogHomeOutSchema = z.object({
  categories: z.array(catalogHomeCategorySchema),
});
export type ProductCatalogHomeOut = z.infer<typeof productCatalogHomeOutSchema>;

/** Maximum catalog tables laid out for one ProductCategory. */
export const CATALOG_LAYOUT_MAX_TABLES = 16;

/** Maximum spec columns per catalog table. */
export const CATALOG_LAYOUT_MAX_SPEC_COLUMNS = 6;

export const layoutCatalogInputSchema = z.object({
  dryRun: z.boolean().default(true),
  batchSize: z.number().int().positive().max(200).default(50),
  categoryIds: z.array(productCategoryShortcode).min(1).max(100).optional(),
  afterCategoryId: productCategoryShortcode.optional(),
  relayout: z.boolean().default(false),
});

export const layoutCatalogOutSchema = z.object({
  dryRun: z.boolean(),
  runId: runShortcode.nullable(),
  scanned: count,
  changed: count,
  categories: z.array(
    z.object({
      id: productCategoryShortcode,
      name: z.string(),
      tables: z.array(
        z.object({
          title: z.string(),
          columns: z.array(catalogTableColumnSchema),
          rowCount: count,
          filledCells: count,
          emptyCells: count,
        }),
      ),
      placed: count,
      unplaced: count,
      filledCells: count,
      emptyCells: count,
      sampleRows: z
        .array(
          namedProduct.extend({
            table: z.string().nullable(),
            cells: catalogCellsSchema,
          }),
        )
        .optional(),
    }),
  ),
  failures: z.array(
    z.object({
      categoryId: productCategoryShortcode,
      productIds: z.array(productShortcode),
      message: z.string(),
    }),
  ),
  remaining: count,
  nextAfterCategoryId: productCategoryShortcode.nullable(),
  /** True when time ran out before any category finished; call the same page again. */
  retrySamePage: z.boolean(),
});
export type LayoutCatalogOut = z.infer<typeof layoutCatalogOutSchema>;

export const undoCatalogLayoutInputSchema = z.object({
  runId: runShortcode,
  dryRun: z.boolean().default(true),
});

const catalogUndoCategorySkip = z.enum([
  "tables_changed_since",
  "category_removed",
]);
export type CatalogUndoCategorySkip = z.infer<typeof catalogUndoCategorySkip>;

const namedCategory = z.object({
  id: productCategoryShortcode,
  name: z.string(),
});

export const undoCatalogLayoutOutSchema = z.object({
  dryRun: z.boolean(),
  categoriesRestored: z.array(namedCategory),
  categoriesSkipped: z.array(
    namedCategory.extend({ reason: catalogUndoCategorySkip }),
  ),
  productsRestored: count,
  productsCleared: count,
});
export type UndoCatalogLayoutOut = z.infer<typeof undoCatalogLayoutOutSchema>;
