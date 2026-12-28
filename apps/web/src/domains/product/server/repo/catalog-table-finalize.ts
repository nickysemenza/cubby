import type {
  CatalogFilterColumnOut,
  CatalogRowOut,
  CatalogTableSectionOut,
} from "@cubby/schemas/catalog-table";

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

function normalizeCatalogSpecCell(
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
  readonly lastPricePosition?: CatalogRowOut["lastPricePosition"];
  readonly unitPrice?: CatalogRowOut["unitPrice"];
  readonly unitPricePosition?: CatalogRowOut["unitPricePosition"];
  readonly purchased?: CatalogRowOut["purchased"];
  readonly onHandUnits: number | null;
  readonly photoUrl: string | null;
  readonly specs: Readonly<Record<string, RawCatalogSpecCell>>;
  readonly group: { readonly id: string; readonly title: string } | null;
}

/**
 * Single server owner (ADR 0040) for catalog column deduplication, letter-size
 * sort values, and filter-chip generation (2–12 distinct values on tables with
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
