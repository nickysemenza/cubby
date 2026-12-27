import type {
  CatalogTableColumn,
  ProductCatalogOut,
} from "@cubby/schemas/catalog-table";
import type { GeneratedGroupChoice } from "@cubby/schemas/entity-projection-types";
import { productCategoryShortcode } from "@cubby/schemas/identifiers";

const PREFIX = "catalog:";
const columnKey = /^[a-z0-9_]{1,40}$/u;
const catalogSpecKey =
  /^catalog:(?:text|number|length|mass|volume|count):(?:[\w.!~*'()-]|%[0-9A-F]{2}){1,480}$/u;
const normalizeLabel = (label: string) =>
  label.trim().toLowerCase().replace(/\s+/gu, " ");

export function inventoryCatalogSpecKey({ label, kind }: CatalogTableColumn) {
  return `${PREFIX}${kind}:${encodeURIComponent(normalizeLabel(label))}`;
}

export const isInventoryCatalogSpecKey = (key: string) =>
  catalogSpecKey.test(key);

export const isInventoryCatalogGroup = (key: string) => key.startsWith(PREFIX);

const single = (value: unknown) =>
  Array.isArray(value) ? (value.length === 1 ? value[0] : undefined) : value;

export function inventoryCatalogCategory(
  category: unknown,
  placement: unknown,
) {
  return single(placement) === "stock"
    ? productCategoryShortcode.safeParse(single(category)).data
    : undefined;
}

export function inventoryCatalogChoices(
  tables: readonly { columns: readonly CatalogTableColumn[] }[],
): GeneratedGroupChoice[] {
  const specs = new Map<string, CatalogTableColumn>();
  for (const table of tables) {
    for (const column of table.columns) {
      if (!columnKey.test(column.key)) continue;
      const groupKey = inventoryCatalogSpecKey(column);
      if (isInventoryCatalogSpecKey(groupKey) && !specs.has(groupKey))
        specs.set(groupKey, column);
    }
  }
  const labelCounts = new Map<string, number>();
  for (const { label } of specs.values()) {
    const normalized = normalizeLabel(label);
    labelCounts.set(normalized, (labelCounts.get(normalized) ?? 0) + 1);
  }
  return [...specs].map<GeneratedGroupChoice>(([groupKey, column]) => ({
    key: groupKey,
    label:
      (labelCounts.get(normalizeLabel(column.label)) ?? 0) > 1
        ? `${column.label} (${column.kind})`
        : column.label,
    icon: "kind",
    section: "core",
    listed: true,
    noValueLabel: "Unknown",
    reason: null,
    value: null,
    filter: null,
    levels: 0,
    levelReason: "Catalog specs have no hierarchy.",
    multiple: false,
    dateKind: null,
    buckets: [],
  }));
}

export function inventoryCatalogGroupingFor(
  catalog: Pick<ProductCatalogOut, "categoryName"> & {
    tables: readonly Pick<
      ProductCatalogOut["tables"][number],
      "title" | "specColumns"
    >[];
  },
) {
  const hasFilaments = (name: string) => /\bfilaments?\b/iu.test(name);
  const tables = catalog.tables.map(({ title, specColumns }) => ({
    title,
    columns: specColumns,
  }));
  const filamentTables = hasFilaments(catalog.categoryName)
    ? tables
    : tables.filter(({ title }) => hasFilaments(title));
  const material = inventoryCatalogChoices(filamentTables).find(
    ({ key }) => key === "catalog:text:material",
  );
  return {
    choices: inventoryCatalogChoices(tables),
    defaultGroup: material ? [{ key: material.key }] : [],
  };
}
