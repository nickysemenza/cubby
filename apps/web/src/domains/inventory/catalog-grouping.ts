import type {
  CatalogTableColumn,
  ProductCatalogOut,
} from "@cubby/schemas/catalog-table";
import type { GeneratedGroupChoice } from "@cubby/schemas/entity-projection-types";
import { productCategoryShortcode } from "@cubby/schemas/identifiers";

const PREFIX = "catalog:";
const catalogColumnKey = /^[a-z0-9_]{1,40}$/u;

export const isInventoryCatalogGroup = (key: string) => key.startsWith(PREFIX);

export function inventoryCatalogColumnKey(key: string) {
  const column = key.slice(PREFIX.length);
  return isInventoryCatalogGroup(key) && catalogColumnKey.test(column)
    ? column
    : undefined;
}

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
  const choices = new Map<string, GeneratedGroupChoice>();
  for (const table of tables) {
    for (const { key, label } of table.columns) {
      if (!catalogColumnKey.test(key)) continue;
      const groupKey = PREFIX + key;
      if (choices.has(groupKey)) continue;
      choices.set(groupKey, {
        key: groupKey,
        label,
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
      });
    }
  }
  return [...choices.values()];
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
    ({ key, label }) =>
      key === "catalog:material" || label.trim().toLowerCase() === "material",
  );
  return {
    choices: inventoryCatalogChoices(tables),
    defaultGroup: material ? [{ key: material.key }] : [],
  };
}
