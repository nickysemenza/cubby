import { z } from "zod";

import {
  productCategoryShortcode,
  productShortcode,
  runShortcode,
} from "./identifier-fields";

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
    from: z.enum(["name", "size", "color"]),
  }),
);
export type CatalogCells = z.infer<typeof catalogCellsSchema>;

const count = z.number().int().nonnegative();
const namedProduct = z.object({ id: productShortcode, name: z.string() });

export const productCatalogInputSchema = z.object({
  categoryId: productCategoryShortcode,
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

const catalogRowOutSchema = z.object({
  id: productShortcode,
  name: z.string(),
  brand: z.string().nullable(),
  size: z.string().nullable(),
  sizeSortValue: z.number().nullable(),
  /** Last paid price in USD dollars, or null when unknown. */
  lastPrice: z.number().nullable(),
  lastPriceDate: z.iso.date().nullable(),
  onHandUnits: z.number().nullable(),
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

const MIN_FILTER_TABLE_ROWS = 8;
const MIN_FILTER_VALUES = 2;
const MAX_FILTER_VALUES = 12;

/** Letter sizes in wearing order, below every measured value. */
const LETTER_SIZE_ORDER = new Map(
  [
    ["xxs", "2xs"],
    ["xs", "x-small", "extra small"],
    ["s", "sm", "small"],
    ["m", "med", "medium"],
    ["l", "lg", "large"],
    ["xl", "x-large", "extra large"],
    ["xxl", "2xl", "xx-large"],
    ["xxxl", "3xl"],
  ].flatMap((names, index, sizes) =>
    names.map((name) => [name, index - sizes.length] as const),
  ),
);

function normalizeForSizeMatch(value: string | null | undefined): string {
  return value?.trim().replace(/\s+/gu, " ").toLowerCase() ?? "";
}

export function normalizeCatalogSpecCell(
  cell:
    | { readonly text: string | null; readonly sortValue: number | null }
    | undefined,
): { readonly text: string | null; readonly sortValue: number | null } {
  if (cell == null) return { text: null, sortValue: null };
  const trimmed = cell.text?.trim() ?? "";
  const sortValue =
    typeof cell.sortValue === "number" && Number.isFinite(cell.sortValue)
      ? cell.sortValue
      : (LETTER_SIZE_ORDER.get(trimmed.toLowerCase()) ?? null);
  return {
    text: trimmed.length > 0 ? trimmed : null,
    sortValue: trimmed.length > 0 ? sortValue : null,
  };
}

interface RawCatalogSpecCell {
  readonly text: string | null;
  readonly sortValue: number | null;
}

export interface RawCatalogRow {
  readonly id: CatalogRowOut["id"];
  readonly name: string;
  readonly brand: string | null;
  readonly size: string | null;
  readonly sizeSortValue: number | null;
  readonly lastPrice: number | null;
  readonly lastPriceDate: string | null;
  readonly onHandUnits: number | null;
  readonly photoUrl: string | null;
  readonly specs: Readonly<Record<string, RawCatalogSpecCell>>;
  readonly group: { readonly id: string; readonly title: string } | null;
}

/**
 * Single owner (ADR 0040) for catalog column deduplication, letter-size sort
 * values, and filter-chip generation (2–12 distinct values on tables with
 * >= 8 rows, merging equal values under their commonest label).
 */
export function finalizeCatalogTableSection(input: {
  readonly id: string;
  readonly title: string;
  readonly specColumns: CatalogTableSectionOut["specColumns"];
  readonly rows: readonly RawCatalogRow[];
}): CatalogTableSectionOut {
  const ownSize = input.specColumns.some(({ key }) => key === "size");
  let showSizeColumn = false;
  let resolvedColumns = input.specColumns;

  if (
    !ownSize &&
    input.rows.some((row) => normalizeForSizeMatch(row.size).length > 0)
  ) {
    showSizeColumn = true;
    const kept: CatalogTableSectionOut["specColumns"] = [];
    for (const column of input.specColumns) {
      let filledSpecCount = 0;
      let allSpecCellsRepeatSize = true;
      let coversEveryRowWithSize = true;

      for (const row of input.rows) {
        const sizeText = normalizeForSizeMatch(row.size);
        const specText = normalizeForSizeMatch(
          normalizeCatalogSpecCell(row.specs[column.key]).text,
        );
        if (specText.length > 0) {
          filledSpecCount += 1;
          if (sizeText.length === 0 || specText !== sizeText) {
            allSpecCellsRepeatSize = false;
          }
        }
        if (sizeText.length > 0 && specText !== sizeText) {
          coversEveryRowWithSize = false;
        }
      }

      if (filledSpecCount > 0 && allSpecCellsRepeatSize) {
        if (coversEveryRowWithSize && showSizeColumn) {
          showSizeColumn = false;
          kept.push(column);
        }
        continue;
      }

      kept.push(column);
    }
    resolvedColumns = kept;
  }

  const filterColumns: CatalogFilterColumnOut[] = [];
  const optionOfByColumn = new Map<string, Map<string, string>>();

  if (input.rows.length >= MIN_FILTER_TABLE_ROWS) {
    for (const column of resolvedColumns) {
      const values = new Map<
        string,
        { sortValue: number | null; texts: Map<string, number> }
      >();
      for (const row of input.rows) {
        const { text, sortValue } = normalizeCatalogSpecCell(
          row.specs[column.key],
        );
        if (text == null) continue;
        const key =
          sortValue === null
            ? normalizeForSizeMatch(text)
            : `= ${Math.round(sortValue * 10_000)}`;
        const entry = values.get(key) ?? { sortValue, texts: new Map() };
        entry.texts.set(text, (entry.texts.get(text) ?? 0) + 1);
        values.set(key, entry);
      }
      if (values.size < MIN_FILTER_VALUES || values.size > MAX_FILTER_VALUES) {
        continue;
      }
      const optionOf = new Map<string, string>();
      const options = [...values.values()]
        .map(({ sortValue, texts }) => {
          const [option] = [...texts].reduce((best, next) =>
            next[1] > best[1] ? next : best,
          );
          for (const text of texts.keys()) optionOf.set(text, option);
          return [option, sortValue] as const;
        })
        .sort(([textA, numA], [textB, numB]) => {
          if (numA !== null && numB !== null && numA !== numB) {
            return numA - numB;
          }
          if (numA !== null && numB === null) return -1;
          if (numA === null && numB !== null) return 1;
          return textA.localeCompare(textB, undefined, {
            sensitivity: "base",
            numeric: true,
          });
        })
        .map(([text]) => text);
      filterColumns.push({ key: column.key, label: column.label, options });
      optionOfByColumn.set(column.key, optionOf);
    }
  }

  const rows: CatalogRowOut[] = input.rows.map((row) => {
    const specs: CatalogRowOut["specs"] = {};
    for (const col of resolvedColumns) {
      const { text, sortValue } = normalizeCatalogSpecCell(row.specs[col.key]);
      const filterOption =
        text !== null
          ? (optionOfByColumn.get(col.key)?.get(text) ?? null)
          : null;
      specs[col.key] = { text, sortValue, filterOption };
    }
    return {
      ...row,
      specs,
      group: row.group ? { id: row.group.id, title: row.group.title } : null,
    };
  });

  return {
    id: input.id,
    title: input.title,
    showSizeColumn,
    specColumns: resolvedColumns,
    filterColumns,
    rows,
  };
}

export const productCatalogOutSchema = z.object({
  categoryId: productCategoryShortcode,
  categoryName: z.string(),
  productCount: count,
  tables: z.array(catalogTableSectionOutSchema),
});
export type ProductCatalogOut = z.infer<typeof productCatalogOutSchema>;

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
