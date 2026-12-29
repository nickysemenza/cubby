import type { CatalogTableColumn } from "@cubby/schemas/catalog-table";
import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  loadCategoryCatalogInputs,
  readProductCatalog,
} from "~/domains/product/server/repo/catalog-tables";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { catalogTable, productCatalogEntry } from "~/server/db/schema";
import { executeEntityAs } from "~/server/entity-kernel/execute";
import { requireActor } from "~/server/http/request-context";
import { createTestRequestContext } from "~/server/testing/request-context";

describe("inventory catalog grouping", () => {
  const ctx = withTestDb();

  it("groups catalog aliases together before paging", async () => {
    const req = requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const category = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic ground meats",
    });
    const home = await insertFieldsFixture(ctx.db, "location", {
      name: "Synthetic storage",
      type: "room",
    });
    const location = await insertFieldsFixture(ctx.db, "location", {
      name: "Synthetic freezer",
      type: "room",
      parentId: home.id,
    });
    const db = getDb(ctx.db);
    const [table] = await db
      .insert(catalogTable)
      .values({
        categoryId: category.id,
        title: "Ground meats",
        columns: [
          { key: "meat_type", label: "Meat type", kind: "text" },
          { key: "lean_fat_ratio", label: "Lean/fat ratio", kind: "text" },
        ],
      })
      .returning();
    const specs = [
      ["Ground Bison", "82% Lean, 18% Fat"],
      ["Bison", "82% Lean - 18% Fat"],
      ["Ground Turkey", "91% Lean"],
    ] as const;
    const products = [];
    for (const [index, [type, ratio]] of specs.entries()) {
      products.push(
        await insertFieldsFixture(ctx.db, "product", {
          name: `Synthetic ${type} ${ratio} ${index}`,
          categoryId: category.id,
        }),
      );
    }
    const hashes = new Map(
      (await loadCategoryCatalogInputs(ctx.db, [category.id])).map(
        ({ id, inputsHash }) => [id, inputsHash],
      ),
    );
    for (const [index, product] of products.entries()) {
      const [type, ratio] = specs[index]!;
      await db.insert(productCatalogEntry).values({
        productId: product.id,
        factsHash: "",
        tableId: table!.id,
        cellsHash: hashes.get(product.id)!,
        cells: {
          meat_type: { value: type, from: "name" },
          lean_fat_ratio: { value: ratio, from: "name" },
        },
      });
      await executeEntityAs(req, "create", {
        entity: "inventory",
        data: {
          productId: product.shortcode,
          locationId: location.shortcode,
          ownerLedgerPartyId: null,
          amount: { value: 1, unit: "each" },
        },
      });
    }

    const read = (pageIndex: number, key: string) =>
      executeEntityAs(req, "list", {
        entity: "inventory",
        filters: {
          categoryFilter: [category.shortcode],
          placementFilter: ["stock"],
        },
        groupBy: [{ key }],
        pagination: { pageIndex, pageSize: 1 },
      });

    for (const [key, first, second] of [
      ["catalog:text:meat%20type", "Bison", "Turkey"],
      ["catalog:text:lean%2Ffat%20ratio", "82/18", "91/9"],
    ] as const) {
      const [page1, page2] = await Promise.all([read(0, key), read(1, key)]);
      expect(
        page1.meta.groups?.map(({ label, count }) => [label, count]),
      ).toEqual([
        [first, 2],
        [second, 1],
      ]);
      expect(
        [page1, page2].map(({ meta }) => meta.memberships?.[0]?.path),
      ).toEqual([[`catalog-value:${first}`], [`catalog-value:${first}`]]);
    }
  });

  it("reads child-only grouping columns for the subtree without loading any product rows", async () => {
    const parent = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "3D printing supplies",
    });
    const child = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Filaments",
      parentId: parent.id,
    });
    await getDb(ctx.db)
      .insert(catalogTable)
      .values({
        categoryId: child.id,
        title: "Spools",
        columns: [{ key: "type", label: "Material", kind: "text" }],
      });
    await insertFieldsFixture(ctx.db, "product", {
      name: "PLA spool",
      categoryId: child.id,
    });

    const subtree = await readProductCatalog(ctx.db, parent.id, "subtree");
    expect(subtree.tables).toEqual([]);
    expect(subtree.groupingTables).toEqual([
      {
        title: "Spools",
        categoryName: "Filaments",
        columns: [{ key: "type", label: "Material", kind: "text" }],
      },
    ]);
    const exact = await readProductCatalog(ctx.db, parent.id, "category");
    expect(exact.groupingTables).toEqual([]);
    expect((await readProductCatalog(ctx.db, child.id)).tables).toHaveLength(1);
  });

  it("groups stock before paging and preserves every entry with missing or invalid catalog evidence", async () => {
    const req = requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const db = getDb(ctx.db);
    const category = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "3D printing supplies",
    });
    const child = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Filaments",
      parentId: category.id,
    });
    const foreign = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Other supplies",
    });
    const [table, childTable, foreignTable] = await db
      .insert(catalogTable)
      .values(
        [category, child, foreign].map(({ id }) => ({
          categoryId: id,
          title: "Filaments",
          columns: [
            {
              key: id === child.id ? "type" : "material",
              label: "Material",
              kind: "text",
            },
            { key: "diameter", label: "Diameter", kind: "length" },
          ] satisfies CatalogTableColumn[],
        })),
      )
      .returning();
    if (!table || !childTable || !foreignTable)
      throw new Error("Catalog fixture creation failed");

    const home = await insertFieldsFixture(ctx.db, "location", {
      name: "Synthetic storage",
      type: "room",
    });
    const [first, second] = await Promise.all(
      ["Stock shelf", "Stock cupboard"].map((name) =>
        insertFieldsFixture(ctx.db, "location", {
          name,
          type: "room",
          parentId: home.id,
        }),
      ),
    );
    if (!first || !second) throw new Error("Location fixture creation failed");
    const products = [];
    for (const name of [
      "ABS spool",
      "PLA spool",
      "Renamed spool",
      "Moved spool",
      "Unassigned spool",
    ]) {
      products.push(
        await insertFieldsFixture(ctx.db, "product", {
          name,
          categoryId: name === "PLA spool" ? child.id : category.id,
        }),
      );
    }
    const hashes = new Map(
      (await loadCategoryCatalogInputs(ctx.db, [category.id, child.id])).map(
        ({ id, inputsHash }) => [id, inputsHash],
      ),
    );
    const stockIds: string[] = [];
    for (const [index, product] of products.entries()) {
      const inputsHash = hashes.get(product.id);
      if (!inputsHash) throw new Error("Missing synthetic Product inputs");
      if (index < 4) {
        await db.insert(productCatalogEntry).values({
          productId: product.id,
          factsHash: "",
          tableId: [table.id, childTable.id, table.id, foreignTable.id][index],
          cellsHash: index === 2 ? "stale" : inputsHash,
          cells: {
            [index === 1 ? "type" : "material"]: {
              value: index === 0 ? "ABS" : " PLA ",
              from: "name",
            },
            diameter: { value: "1.75 mm", from: "name" },
          },
        });
      }
      for (const location of index === 1 ? [first, second] : [first]) {
        const { item } = await executeEntityAs(req, "create", {
          entity: "inventory",
          data: {
            productId: product.shortcode,
            locationId: location.shortcode,
            ownerLedgerPartyId: null,
            amount: { value: 1, unit: "each" },
          },
        });
        stockIds.push(item.id);
      }
      if (index === 0) {
        await executeEntityAs(req, "create", {
          entity: "inventory",
          data: {
            productId: product.shortcode,
            locationId: first.shortcode,
            ownerLedgerPartyId: null,
            amount: { value: 1, unit: "each" },
            placement: "installed",
          },
        });
      }
    }

    const read = (
      pageIndex: number,
      key = "catalog:text:material",
      placement: "stock" | "installed" = "stock",
      includeSubProductCategories?: boolean,
    ) =>
      executeEntityAs(req, "list", {
        entity: "inventory",
        filters: {
          categoryFilter: [category.shortcode],
          placementFilter: [placement],
          includeSubProductCategories,
        },
        groupBy: [{ key }],
        pagination: { pageIndex, pageSize: 2 },
      });
    const pages = [];
    for (const pageIndex of [0, 1, 2]) pages.push(await read(pageIndex));
    expect(
      pages[0]?.meta.groups?.map(({ label, count }) => [label, count]),
    ).toEqual([
      ["ABS", 1],
      ["PLA", 2],
      ["Unknown", 3],
    ]);
    expect(
      pages.map(({ meta }) => meta.memberships?.map(({ path }) => path[0])),
    ).toEqual([
      ["catalog-value:ABS", "catalog-value:PLA"],
      ["catalog-value:PLA", FILTER_NONE],
      [FILTER_NONE, FILTER_NONE],
    ]);
    expect(
      pages.flatMap(({ items }) => items.map(({ id }) => id)).sort(),
    ).toEqual(stockIds.sort());
    const exact = await read(0, "catalog:text:material", "stock", false);
    expect(
      exact.meta.groups?.map(({ label, count }) => [label, count]),
    ).toEqual([
      ["ABS", 1],
      ["Unknown", 3],
    ]);
    const diameter = await read(0, "catalog:length:diameter");
    expect(
      diameter.meta.groups?.map(({ label, count }) => [label, count]),
    ).toEqual([
      ["1.75 mm", 3],
      ["Unknown", 3],
    ]);
    await expect(read(0, "catalog:text:missing")).rejects.toThrow(
      /Unknown catalog grouping field/u,
    );
    await expect(read(0, "catalog:text:material", "installed")).rejects.toThrow(
      /requires stock/u,
    );
  });
});
