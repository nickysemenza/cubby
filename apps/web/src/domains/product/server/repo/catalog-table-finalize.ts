import type {
  CatalogFilterColumnOut,
  CatalogRowOut,
  CatalogTableSectionOut,
} from "@cubby/schemas/catalog-table";
import {
  productColorFamily,
  standardProductSwatch,
} from "@cubby/schemas/product-color";
import {
  compareSizeLabels,
  normalizeSizeFacetKey,
  parseSizeSortKey,
} from "@cubby/schemas/size";

import {
  catalogValue,
  hasCanonicalCatalogValues,
} from "~/domains/product/catalog-value";

const MIN_FILTER_TABLE_ROWS = 8;
const MIN_FILTER_VALUES = 2;
const MAX_FILTER_VALUES = 12;
/** Fewer rows than this leave a Color or Finish column mostly empty. */
const MIN_BUILT_IN_ROWS = 2;

const filterHelps = (rowCount: number, valueCount: number) =>
  rowCount >= MIN_FILTER_TABLE_ROWS &&
  valueCount >= MIN_FILTER_VALUES &&
  valueCount <= MAX_FILTER_VALUES;

type LabeledColumn = { readonly label: string };
export const isColorColumn = ({ label }: LabeledColumn) =>
  /^colou?rs?$/iu.test(label.trim());
export const isFinishColumn = ({ label }: LabeledColumn) =>
  /^(?:finish(?:es)?|sheen)$/iu.test(label.trim());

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

function sizeCellSortValue(value: string): number | null {
  const letter = LETTER_SIZE_ORDER.get(value.toLowerCase());
  if (letter !== undefined) return letter;
  const parsed = parseSizeSortKey(value);
  if (!parsed) return null;
  return (
    parsed.groupOrder * 10_000 + parsed.primary * 10 + parsed.secondary * 0.01
  );
}

function normalizeCatalogSpecCell(
  key: string,
  cell: RawCatalogSpecCell | undefined,
): {
  readonly text: string | null;
  readonly canonical: string | null;
  readonly sortValue: number | null;
} {
  const trimmed = cell?.text?.trim() ?? "";
  if (trimmed.length === 0) {
    return { text: null, canonical: null, sortValue: null };
  }
  if (hasCanonicalCatalogValues(key)) {
    return {
      text: trimmed,
      canonical: catalogValue(key, trimmed),
      sortValue: null,
    };
  }
  const sortValue =
    typeof cell?.sortValue === "number" && Number.isFinite(cell.sortValue)
      ? cell.sortValue
      : key === "size"
        ? sizeCellSortValue(trimmed)
        : null;
  return { text: trimmed, canonical: null, sortValue };
}

interface RawCatalogSpecCell {
  readonly text: string | null;
  readonly sortValue: number | null;
}

export interface RawCatalogRow {
  readonly id: CatalogRowOut["id"];
  readonly name: string;
  readonly brand: string | null;
  readonly color: CatalogRowOut["color"];
  readonly finish: string | null;
  readonly size: string | null;
  readonly sizeSortValue: number | null;
  readonly lastPrice: number | null;
  readonly lastPriceDate: string | null;
  readonly lastPricePosition?: CatalogRowOut["lastPricePosition"];
  readonly unitPrice?: CatalogRowOut["unitPrice"];
  readonly unitPricePosition?: CatalogRowOut["unitPricePosition"];
  readonly purchased?: CatalogRowOut["purchased"];
  readonly onHandUnits: number | null;
  readonly onHandUnitsLabel?: CatalogRowOut["onHandUnitsLabel"];
  readonly photoUrl: string | null;
  readonly specs: Readonly<Record<string, RawCatalogSpecCell>>;
  readonly group: { readonly id: string; readonly title: string } | null;
}

/**
 * Single server owner (ADR 0040) for catalog column deduplication (including
 * the built-in Color and Finish against a table's own), letter-size
 * sort values, and filter-chip generation (2–12 distinct values on tables with
 * >= 8 rows, merging equal values under their commonest label).
 */
export function finalizeCatalogTableSection(input: {
  readonly id: string;
  readonly title: string;
  readonly specColumns: CatalogTableSectionOut["specColumns"];
  readonly rows: readonly RawCatalogRow[];
}): CatalogTableSectionOut {
  const showColorColumn =
    input.rows.filter((row) => row.color).length >= MIN_BUILT_IN_ROWS;
  const specColumns = showColorColumn
    ? input.specColumns.filter((column) => !isColorColumn(column))
    : input.specColumns;
  // A table's own Finish column holds more than the built-in one would.
  const showFinishColumn =
    !specColumns.some(isFinishColumn) &&
    input.rows.filter((row) => row.finish).length >= MIN_BUILT_IN_ROWS;
  const families = productColorFamily.options.filter((family) =>
    input.rows.some((row) => row.color?.families.includes(family)),
  );
  const colorFilter =
    showColorColumn && filterHelps(input.rows.length, families.length)
      ? families.map((family) => ({
          family,
          hex: standardProductSwatch(family),
        }))
      : [];

  const ownSize = specColumns.some(({ key }) => key === "size");
  let showSizeColumn = false;
  let resolvedColumns = specColumns;

  if (
    !ownSize &&
    input.rows.some((row) => normalizeForSizeMatch(row.size).length > 0)
  ) {
    showSizeColumn = true;
    const kept: CatalogTableSectionOut["specColumns"] = [];
    for (const column of specColumns) {
      let filledSpecCount = 0;
      let allSpecCellsRepeatSize = true;
      let coversEveryRowWithSize = true;

      for (const row of input.rows) {
        const sizeText = normalizeForSizeMatch(row.size);
        const specText = normalizeForSizeMatch(row.specs[column.key]?.text);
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

  const sizeFilter = (() => {
    if (
      (!showSizeColumn && !ownSize) ||
      input.rows.length < MIN_FILTER_TABLE_ROWS
    ) {
      return [];
    }
    const labelsByKey = new Map<string, Map<string, number>>();
    for (const row of input.rows) {
      const raw = ownSize ? row.specs.size?.text : row.size;
      const trimmed = raw?.trim().replace(/\s+/gu, " ") ?? "";
      const key = normalizeSizeFacetKey(trimmed);
      if (!key) continue;
      const counts = labelsByKey.get(key) ?? new Map<string, number>();
      counts.set(trimmed, (counts.get(trimmed) ?? 0) + 1);
      labelsByKey.set(key, counts);
    }
    if (labelsByKey.size < MIN_FILTER_VALUES) return [];
    return [...labelsByKey.values()]
      .map(
        (counts) =>
          [...counts].reduce((best, next) =>
            next[1] > best[1] ? next : best,
          )[0],
      )
      .sort(compareSizeLabels);
  })();

  const filterColumns: CatalogFilterColumnOut[] = [];
  const optionOfByColumn = new Map<string, Map<string, string>>();

  if (input.rows.length >= MIN_FILTER_TABLE_ROWS) {
    for (const column of resolvedColumns) {
      // Exact-label `sizeFilter` owns Size filtering so `US 8` and `UK 8` never merge.
      if (column.key === "size") continue;
      const values = new Map<
        string,
        { sortValue: number | null; texts: Map<string, number> }
      >();
      for (const row of input.rows) {
        const { text, canonical, sortValue } = normalizeCatalogSpecCell(
          column.key,
          row.specs[column.key],
        );
        const label = canonical ?? text;
        if (label == null) continue;
        const key =
          sortValue === null
            ? normalizeForSizeMatch(label)
            : `= ${Math.round(sortValue * 10_000)}`;
        const entry = values.get(key) ?? { sortValue, texts: new Map() };
        entry.texts.set(label, (entry.texts.get(label) ?? 0) + 1);
        values.set(key, entry);
      }
      if (!filterHelps(input.rows.length, values.size)) continue;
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
      const { text, canonical, sortValue } = normalizeCatalogSpecCell(
        col.key,
        row.specs[col.key],
      );
      const label = canonical ?? text;
      // Clients also use canonical labels to sort tables without filter chips.
      const filterOption =
        label !== null
          ? (optionOfByColumn.get(col.key)?.get(label) ?? canonical)
          : null;
      specs[col.key] = { text, sortValue, filterOption };
    }
    return { ...row, specs };
  });

  return {
    id: input.id,
    title: input.title,
    showSizeColumn,
    showColorColumn,
    showFinishColumn,
    colorFilter,
    sizeFilter,
    specColumns: resolvedColumns,
    filterColumns,
    rows,
  };
}
