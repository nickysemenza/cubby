import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vite-plus/test";

import {
  groupBySearchValue,
  listGroupingFor,
} from "~/entity/entity-list/list-grouping";
import { search as inventorySearch } from "~/entity/generated/entity-search.inventory.gen";
import { search as productSearch } from "~/entity/generated/entity-search.product.gen";

import {
  inventoryCatalogCategory,
  inventoryCatalogChoices,
  inventoryCatalogGroupingFor,
} from "./catalog-grouping";

const catalog = inventoryCatalogGroupingFor({
  categoryName: "3D printing supplies",
  tables: [
    {
      title: "Nozzles",
      specColumns: [
        { key: "type", label: "Thread", kind: "text", align: "start" },
      ],
    },
    {
      title: "Filaments",
      specColumns: [
        { key: "type", label: "Material", kind: "text", align: "start" },
        { key: "diameter", label: "Diameter", kind: "length", align: "end" },
      ],
    },
    {
      title: "Resins",
      specColumns: [
        { key: "material", label: "Material", kind: "text", align: "start" },
        { key: "viscosity", label: "Viscosity", kind: "number", align: "end" },
      ],
    },
  ],
});

describe("inventory catalog grouping", () => {
  const client = new QueryClient();

  it("merges compatible labels across stored keys and separates different kinds", () => {
    const choices = inventoryCatalogChoices([
      { columns: [{ key: "pitch", label: "Thread pitch", kind: "text" }] },
      { columns: [{ key: "thread", label: " thread  pitch ", kind: "text" }] },
      { columns: [{ key: "pitch", label: "Thread pitch", kind: "length" }] },
    ]);
    expect(choices.map(({ key, label }) => [key, label])).toEqual([
      ["catalog:text:thread%20pitch", "Thread pitch (text)"],
      ["catalog:length:thread%20pitch", "Thread pitch (length)"],
    ]);
  });

  it("defaults to the filament table's Material in a mixed category and offers every spec column", () => {
    expect(catalog.choices.map(({ label }) => label)).toEqual([
      "Thread",
      "Material",
      "Diameter",
      "Viscosity",
    ]);
    expect(listGroupingFor(client, "inventory", {}, catalog)).toEqual([
      { key: "catalog:text:material" },
    ]);
  });

  it("keeps an explicit dimension or None and ignores unavailable URL keys", () => {
    for (const dimensions of [
      [],
      [{ key: "catalog:length:diameter" }],
      [{ key: "location" }],
    ]) {
      const groupBy = groupBySearchValue(client, "inventory", dimensions);
      expect(groupBy).toEqual(dimensions);
      const search = inventorySearch.schema.parse({
        category: "CAT-4K7M",
        placement: "stock",
        groupBy,
      });
      expect(inventoryCatalogCategory(search.category, search.placement)).toBe(
        "CAT-4K7M",
      );
      expect(listGroupingFor(client, "inventory", search, catalog)).toEqual(
        dimensions,
      );
    }
    expect(
      listGroupingFor(
        client,
        "inventory",
        {
          groupBy: [{ key: "catalog:text:missing" }, { key: "location" }],
        },
        catalog,
      ),
    ).toEqual([{ key: "location" }]);
    expect(
      listGroupingFor(client, "inventory", {
        groupBy: [{ key: "catalog:text:material" }],
      }),
    ).toEqual([]);
  });

  it("admits catalog keys only on the inventory route and recognizes single-category stock", () => {
    const groupBy = [{ key: "catalog:text:material" }];
    expect(productSearch.schema.parse({ groupBy }).groupBy).toBeUndefined();
    expect(
      inventorySearch.schema.parse({ groupBy: [{ key: "catalog:bad/key" }] })
        .groupBy,
    ).toBeUndefined();
    expect(
      inventoryCatalogCategory("CAT-4K7M,CAT-4K7N", "stock"),
    ).toBeUndefined();
    expect(
      inventoryCatalogCategory("CAT-4K7M", "stock,installed"),
    ).toBeUndefined();
  });
});
