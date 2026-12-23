import {
  parseShortcodeFor,
  type ProductCategoryId,
  type ProductId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { attachExistingImageToEntity } from "~/domains/image/server/repo/image";
import {
  layoutCatalog,
  undoCatalogLayout,
} from "~/domains/maintenance/server/operations/layout-catalog";
import {
  automaticCatalogPlacementOpen,
  readProductCatalog,
  readProductCatalogHome,
} from "~/domains/product/server/repo/catalog-tables";
import {
  deleteProducts,
  updateProduct,
} from "~/domains/product/server/repo/crud";
import { mergeProducts } from "~/domains/product/server/repo/merge";
import {
  placeCatalogProduct,
  type CatalogTablePorts,
} from "~/domains/product/server/service/catalog-tables";
import { placeAwaitingProductsPage } from "~/domains/product/server/service/product-groups";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { catalogTable, productCatalogEntry } from "~/server/db/schema";
import { deleteByPolicy } from "~/server/generic/removal/repo/dispositions";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { createImageFixture } from "~/server/testing/repo.fixtures";

const fastenerPorts: CatalogTablePorts = {
  layout: async () => ({
    layout: {
      tables: [
        {
          title: "Machine screws",
          columns: [
            { key: "thread", label: "Thread", kind: "text" },
            { key: "length", label: "Length", kind: "length" },
            { key: "unused", label: "Unused", kind: "text" },
          ],
        },
        {
          title: "Wood screws",
          columns: [{ key: "length", label: "Length", kind: "length" }],
        },
      ],
    },
    answerHash: "layout-v1",
  }),
  rows: async (_db, _cat, tables, products) => ({
    rows: {
      rows: products.map((p, i) => {
        if (p.name.toLowerCase().includes("unplaced"))
          return { item: i + 1, table: null, cells: [] };
        const idx =
          tables.findIndex(
            (t) =>
              t.title ===
              (p.name.toLowerCase().includes("wood")
                ? "Wood screws"
                : "Machine screws"),
          ) + 1;
        const len = /(\d+(?:-\d+\/\d+)?\s*(?:in|mm))/iu.exec(p.name)?.[1];
        const thd = /(#\d+-\d+|M\d+)/iu.exec(p.name)?.[1];
        return {
          item: i + 1,
          table: idx > 0 ? idx : 1,
          cells: [
            ...(thd ? [{ key: "thread", value: thd }] : []),
            ...(len ? [{ key: "length", value: len }] : []),
            { key: "unused", value: "Titanium" }, // invented: must be dropped
          ],
        };
      }),
    },
    answerHash: "rows-v1",
  }),
};

describe("catalog tables", () => {
  const ctx = withTestDb();
  const category = (name: string, parentId?: ProductCategoryId) =>
    insertWithShortcode(ctx.db, "productCategory", {
      name,
      parentId: parentId ?? null,
    });
  const brand = async (name = "Northstar") =>
    (await insertWithShortcode(ctx.db, "vendor", { name })).id;
  const item = (
    name: string,
    categoryId: ProductCategoryId | null,
    extra: { brandId?: VendorId | null; size?: string | null } = {},
  ) =>
    insertWithShortcode(ctx.db, "product", {
      name,
      categoryId,
      brandId: extra.brandId ?? null,
      size: extra.size ?? null,
    });
  const patch = (
    id: ProductId,
    data: { name?: string; categoryId?: ProductCategoryId | null },
  ) =>
    updateProduct(ctx.db, id, data, ctx.actor, (_tx, row) =>
      Promise.resolve(row),
    );

  it("gates upkeep, lays out, drops invented cells, and reads catalog + catalogHome", async () => {
    const parent = await category("Hardware");
    const fasteners = await category("Fasteners", parent.id);
    const maker = await brand("Acme Forge");
    const s1 = await item("Pan Screw #8-32 1 in", fasteners.id, {
      brandId: maker,
      size: "1 in",
    });
    await item("Wood Screw 2 in", fasteners.id, {
      brandId: maker,
      size: "2 in",
    });
    const odd = await item("Unplaced Anchor Clip", fasteners.id, {
      brandId: maker,
    });

    const img = await createImageFixture(ctx.db, "synthetic-screw", {
      source: "own",
    });
    await attachExistingImageToEntity(
      ctx.db,
      {
        imageId: parseShortcodeFor("image", img.shortcode),
        targetId: s1.shortcode,
        purpose: "item",
      },
      ctx.actor,
    );
    const shelf = await insertWithShortcode(ctx.db, "location", {
      name: "Bin A",
      type: "box",
    });
    await insertWithShortcode(ctx.db, "inventory", {
      productId: s1.id,
      locationId: shelf.id,
      amountValue: 40,
      amountUnit: "each",
    });
    await insertWithShortcode(ctx.db, "expense", {
      name: "Screw order",
      productId: s1.id,
      cost: moneyToMinor(12),
      productQuantity: 2,
      date: "2026-12-01",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
    });

    expect(await automaticCatalogPlacementOpen(ctx.db)).toBe(false);
    expect(await placeCatalogProduct(ctx.db, s1.id, fastenerPorts)).toBe(false);

    const dry = await layoutCatalog(
      ctx.db,
      ctx.actor,
      { dryRun: true, categoryIds: [fasteners.shortcode] },
      fastenerPorts,
    );
    expect(dry.runId).toBeNull();
    expect(dry.categories[0]).toMatchObject({ placed: 2, unplaced: 1 });
    expect(dry.categories[0]!.sampleRows).toHaveLength(3);
    expect(await getDb(ctx.db).select().from(catalogTable)).toHaveLength(0);

    const applied = await layoutCatalog(
      ctx.db,
      ctx.actor,
      { dryRun: false, categoryIds: [fasteners.shortcode] },
      fastenerPorts,
    );
    expect(applied.runId).not.toBeNull();
    expect(await automaticCatalogPlacementOpen(ctx.db)).toBe(true);

    const catalog = await readProductCatalog(ctx.db, fasteners.id);
    expect(catalog.tables.map((t) => t.title)).toEqual([
      "Machine screws",
      "Wood screws",
      "Other",
    ]);
    expect(catalog.tables[0]!.specColumns.map((c) => c.key)).toEqual([
      "thread",
      "length",
    ]);
    expect(catalog.tables[0]!.rows[0]).toMatchObject({
      id: s1.shortcode,
      brand: "Acme Forge",
      size: "1 in",
      lastPrice: 6,
      lastPriceDate: "2026-12-01",
      onHandUnits: 40,
      specs: {
        thread: { text: "#8-32", sortValue: null },
        length: { text: "1 in", sortValue: 25.4 },
      },
      group: null,
    });
    expect(catalog.tables[0]!.rows[0]!.photoUrl).toBeTruthy();
    expect(catalog.tables[2]!.rows.map((r) => r.id)).toEqual([odd.shortcode]);

    const home = await readProductCatalogHome(ctx.db);
    const parentNode = home.categories.find((c) => c.id === parent.shortcode)!;
    expect(parentNode.productCount).toBe(3);
    expect(parentNode.coverUrls).toHaveLength(1);
    expect(parentNode.children[0]!.tableTitles).toEqual([
      "Machine screws",
      "Wood screws",
    ]);
  });

  it("keeps product group members together in one table sorted by size", async () => {
    const bolts = await category("Bolts");
    const maker = await brand("Ironworks");
    const small = await item("Hex Bolt #10-24 1/2 in", bolts.id, {
      brandId: maker,
      size: "1/2 in",
    });
    const large = await item("Hex Bolt #10-24 2 in", bolts.id, {
      brandId: maker,
      size: "2 in",
    });
    const groupKey = crypto.randomUUID();
    await getDb(ctx.db)
      .insert(productCatalogEntry)
      .values([
        { productId: small.id, groupKey, facts: {}, factsHash: "g" },
        { productId: large.id, groupKey, facts: {}, factsHash: "g" },
      ]);

    const splitting: CatalogTablePorts = {
      layout: fastenerPorts.layout,
      rows: async (_db, _c, _t, prods) => ({
        rows: {
          rows: prods.map((p, i) => ({
            item: i + 1,
            table: p.name.includes("2 in") ? 2 : 1,
            cells: [
              { key: "length", value: p.size ?? null },
              { key: "thread", value: "#10-24" },
            ],
          })),
        },
        answerHash: "split",
      }),
    };
    await layoutCatalog(
      ctx.db,
      ctx.actor,
      { dryRun: false, categoryIds: [bolts.shortcode] },
      splitting,
    );
    const catalog = await readProductCatalog(ctx.db, bolts.id);
    expect(catalog.tables).toHaveLength(1);
    expect(catalog.tables[0]!.rows.map((r) => r.id)).toEqual([
      small.shortcode,
      large.shortcode,
    ]);
    expect(catalog.tables[0]!.rows[0]!.group).toEqual({
      id: `group-${small.shortcode}`,
      title: "Hex Bolt #10-24",
    });
  });

  it("keeps layout sticky, replaces on relayout, and handles category changes", async () => {
    const catA = await category("Screws");
    const catB = await category("Nuts");
    const p1 = await item("Pan Screw #8-32 1 in", catA.id, { size: "1 in" });

    await layoutCatalog(
      ctx.db,
      ctx.actor,
      { dryRun: false, categoryIds: [catA.shortcode] },
      fastenerPorts,
    );
    const before = await getDb(ctx.db)
      .select()
      .from(catalogTable)
      .where(eq(catalogTable.categoryId, catA.id));

    const evolving: CatalogTablePorts = {
      layout: async () => ({
        layout: {
          tables: [
            {
              title: "Machine screws",
              columns: [{ key: "head", label: "Head", kind: "text" }],
            },
            {
              title: "Sheet screws",
              columns: [{ key: "length", label: "Length", kind: "length" }],
            },
          ],
        },
        answerHash: "v2",
      }),
      rows: fastenerPorts.rows,
    };
    await layoutCatalog(
      ctx.db,
      ctx.actor,
      { dryRun: false, categoryIds: [catA.shortcode] },
      evolving,
    );
    const sticky = await getDb(ctx.db)
      .select()
      .from(catalogTable)
      .where(eq(catalogTable.categoryId, catA.id));
    expect(sticky).toHaveLength(3);
    expect(sticky.find((t) => t.title === "Machine screws")!.id).toBe(
      before.find((t) => t.title === "Machine screws")!.id,
    );
    expect(
      sticky
        .find((t) => t.title === "Machine screws")!
        .columns.map((c) => c.key),
    ).toEqual(["thread", "length", "unused", "head"]);

    // A relayout whose rows could not all be read changes nothing.
    const shown = await readProductCatalog(ctx.db, catA.id);
    const failed = await layoutCatalog(
      ctx.db,
      ctx.actor,
      { dryRun: false, categoryIds: [catA.shortcode], relayout: true },
      {
        layout: evolving.layout,
        rows: () => Promise.reject(new Error("no answer")),
      },
    );
    expect(failed).toMatchObject({
      changed: 0,
      categories: [],
      failures: [{ productIds: [p1.shortcode], message: "no answer" }],
    });
    expect(await readProductCatalog(ctx.db, catA.id)).toEqual(shown);

    await patch(p1.id, { categoryId: catB.id });
    expect((await readProductCatalog(ctx.db, catA.id)).productCount).toBe(0);
    expect(
      (await readProductCatalog(ctx.db, catB.id)).tables.map((t) => t.title),
    ).toEqual(["Other"]);
    expect(await placeCatalogProduct(ctx.db, p1.id, fastenerPorts)).toBe(true);
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(productCatalogEntry)
          .where(eq(productCatalogEntry.productId, p1.id))
      )[0]!.tableId,
    ).toBeNull();

    await item("Sheet Screw 1 in", catA.id);
    await layoutCatalog(
      ctx.db,
      ctx.actor,
      { dryRun: false, categoryIds: [catA.shortcode], relayout: true },
      evolving,
    );
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(catalogTable)
          .where(eq(catalogTable.categoryId, catA.id))
      ).map((t) => t.title),
    ).toEqual(["Machine screws", "Sheet screws"]);
  });

  it("undoes a Run, skipping changed rows, and closes gate on full undo", async () => {
    const cat = await category("Undo Cat");
    const p1 = await item("Pan Screw #8-32 1 in", cat.id);
    const p2 = await item("Pan Screw #8-32 2 in", cat.id);
    const run1 = await layoutCatalog(
      ctx.db,
      ctx.actor,
      { dryRun: false, categoryIds: [cat.shortcode] },
      fastenerPorts,
    );
    await patch(p2.id, { name: "Pan Screw #8-32 3 in" });

    const preview = await undoCatalogLayout(ctx.db, ctx.actor, {
      runId: run1.runId!,
      dryRun: true,
    });
    expect(preview.restored.map((r) => r.id)).toEqual([p1.shortcode]);
    expect(preview.skipped).toEqual([
      {
        id: p2.shortcode,
        name: "Pan Screw #8-32 3 in",
        reason: "changed_since",
      },
    ]);

    await undoCatalogLayout(ctx.db, ctx.actor, {
      runId: run1.runId!,
      dryRun: false,
    });
    const entries = await getDb(ctx.db).select().from(productCatalogEntry);
    expect(entries.find((e) => e.productId === p1.id)!.tableId).toBeNull();
    expect(entries.find((e) => e.productId === p2.id)!.tableId).not.toBeNull();
    expect(await automaticCatalogPlacementOpen(ctx.db)).toBe(false);

    const cat2 = await category("Clean Undo");
    await item("Pan Screw #8-32 1 in", cat2.id);
    const run2 = await layoutCatalog(
      ctx.db,
      ctx.actor,
      { dryRun: false, categoryIds: [cat2.shortcode] },
      fastenerPorts,
    );
    const undone2 = await undoCatalogLayout(ctx.db, ctx.actor, {
      runId: run2.runId!,
      dryRun: false,
    });
    expect(undone2.tablesRestored).toBe(2);
    expect(
      await getDb(ctx.db)
        .select()
        .from(catalogTable)
        .where(eq(catalogTable.categoryId, cat2.id)),
    ).toHaveLength(0);
  });

  it("drops stale answers under lock, handles upkeep, merge/delete hooks, and timeout budget", async () => {
    const cat = await category("Lock Test");
    const p1 = await item("Pan Screw #8-32 1 in", cat.id);

    const timedOut = await layoutCatalog(
      ctx.db,
      ctx.actor,
      { dryRun: true, categoryIds: [cat.shortcode] },
      fastenerPorts,
      -1,
    );
    expect(timedOut.failures[0]!.message).toContain("ran out of time");

    const racing: CatalogTablePorts = {
      layout: fastenerPorts.layout,
      rows: async (db, c, t, prods, r) => {
        await patch(p1.id, { name: "Pan Screw #10-24 2 in" });
        return fastenerPorts.rows(db, c, t, prods, r);
      },
    };
    expect(
      (
        await layoutCatalog(
          ctx.db,
          ctx.actor,
          { dryRun: false, categoryIds: [cat.shortcode] },
          racing,
        )
      ).failures,
    ).toHaveLength(1);
    expect(
      (
        await placeAwaitingProductsPage(
          ctx.db,
          { afterId: null },
          undefined,
          fastenerPorts,
        )
      ).placed,
    ).toBe(1);

    const p2 = await item("Pan Screw #8-32 1 in", cat.id);
    const racingOne: CatalogTablePorts = {
      layout: fastenerPorts.layout,
      rows: async (db, c, t, prods, r) => {
        await patch(p2.id, { name: "Wood Screw 2 in" });
        return fastenerPorts.rows(db, c, t, prods, r);
      },
    };
    expect(await placeCatalogProduct(ctx.db, p2.id, racingOne)).toBe(false);
    await deleteProducts(ctx.db, [p2.id], ctx.actor);

    const loser = await item("Pan Screw #10-24 2 in dup", cat.id);
    await placeCatalogProduct(ctx.db, loser.id, fastenerPorts);
    await mergeProducts(
      ctx.db,
      {
        keepId: parseShortcodeFor("product", p1.shortcode),
        mergeIds: [parseShortcodeFor("product", loser.shortcode)],
      },
      ctx.actor,
    );
    const kept = await getDb(ctx.db).select().from(productCatalogEntry);
    expect(kept.map((e) => e.productId)).toEqual([p1.id]);
    expect(kept[0]!.cellsHash).toBe("");

    await deleteProducts(ctx.db, [p1.id], ctx.actor);
    await withTransaction(ctx.db, (tx) =>
      deleteByPolicy(tx, {
        entity: "productCategory",
        ids: [cat.id],
        actor: ctx.actor,
      }),
    );
    expect(
      await getDb(ctx.db)
        .select()
        .from(catalogTable)
        .where(eq(catalogTable.categoryId, cat.id)),
    ).toHaveLength(0);
  });
});
