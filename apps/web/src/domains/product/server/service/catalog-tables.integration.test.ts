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
  correctProductGroup,
  productsAwaitingPlacement,
} from "~/domains/product/server/repo/product-groups";
import {
  placeCatalogProduct,
  type CatalogTablePorts,
} from "~/domains/product/server/service/catalog-tables";
import {
  placeAwaitingProductsPage,
  placeProduct,
} from "~/domains/product/server/service/product-groups";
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
        const want = p.name.toLowerCase().includes("wood")
          ? "Wood screws"
          : "Machine screws";
        const idx = tables.findIndex((t) => t.title === want) + 1;
        const len = /(\d+(?:-\d+\/\d+)?\s*(?:in|mm))/iu.exec(p.name)?.[1];
        const thd = /(#\d+-\d+|M\d+)/iu.exec(p.name)?.[1];
        return {
          item: i + 1,
          table: idx > 0 ? idx : 1,
          cells: [
            ...(thd ? [{ key: "thread", value: thd }] : []),
            ...(len ? [{ key: "length", value: len }] : []),
            { key: "unused", value: "Titanium" }, // invented: dropped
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

  it("ranks last paid and unit prices across categories in the same family", async () => {
    const first = await category("Baking chocolate");
    const second = await category("Drinking chocolate");
    const brandId = await brand();
    const groupKey = crypto.randomUUID();
    for (const [price, flavor, categoryId] of [
      [10, "Milk", first.id],
      [20, "Dark", first.id],
      [30, "Extra Dark", second.id],
    ] as const) {
      const product = await item(`${flavor} Chocolate 1 oz`, categoryId, {
        brandId,
        size: "1 oz",
      });
      await getDb(ctx.db)
        .insert(productCatalogEntry)
        .values({
          productId: product.id,
          groupKey,
          facts: { amount: { value: "1 oz", from: "name" } },
          factsHash: "chocolate-family",
        });
      await insertWithShortcode(ctx.db, "expense", {
        name: "Paid order",
        productId: product.id,
        cost: moneyToMinor(price),
        productQuantity: 1,
        date: "2026-11-01",
        lineKind: "principal",
        costType: "materials",
        trade: "other",
      });
    }

    const [firstCatalog, secondCatalog] = await Promise.all([
      readProductCatalog(ctx.db, first.id),
      readProductCatalog(ctx.db, second.id),
    ]);
    const firstRows = firstCatalog.tables.flatMap(({ rows }) => rows);
    const [high] = secondCatalog.tables.flatMap(({ rows }) => rows);
    const low = firstRows.find(({ lastPrice }) => lastPrice === 10);
    const middle = firstRows.find(({ lastPrice }) => lastPrice === 20);
    expect(low).toMatchObject({
      lastPricePosition: "Low",
      unitPricePosition: "Low",
    });
    expect(middle?.unitPrice?.price).toBeCloseTo(20);
    expect(middle?.lastPricePosition).toBeUndefined();
    expect(middle?.unitPricePosition).toBeUndefined();
    expect(high).toMatchObject({
      group: null,
      lastPrice: 30,
      lastPricePosition: "High",
      unitPricePosition: "High",
    });
  });

  it("gates upkeep, drops invented cells, hides stale cells (F), and finds latest paid price past free lines (L)", async () => {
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
      name: "Paid order",
      productId: s1.id,
      cost: moneyToMinor(12),
      productQuantity: 2,
      date: "2026-11-01",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
    });
    // L: 25 newer zero-cost lines must not hide the paid price.
    for (let i = 0; i < 25; i++) {
      await insertWithShortcode(ctx.db, "expense", {
        name: `Free ${i}`,
        productId: s1.id,
        cost: 0n,
        productQuantity: 1,
        date: "2026-12-01",
        lineKind: "principal",
        costType: "materials",
        trade: "other",
      });
    }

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
    expect(catalog.tables[0]!.showSizeColumn).toBe(false);
    expect(catalog.tables[0]!.filterColumns).toEqual([]);
    expect(catalog.tables[0]!.specColumns.map((c) => c.key)).toEqual([
      "thread",
      "length",
    ]);
    expect(catalog.tables[0]!.rows[0]).toMatchObject({
      id: s1.shortcode,
      brand: "Acme Forge",
      lastPrice: 6,
      lastPriceDate: "2026-11-01",
      onHandUnits: 40,
      specs: {
        thread: { text: "#8-32", sortValue: null, filterOption: null },
        length: { text: "1 in", sortValue: 25.4, filterOption: null },
      },
    });
    expect(catalog.tables[2]!.rows.map((r) => r.id)).toEqual([odd.shortcode]);

    // F: Renaming s1 makes cellsHash stale; row stays in table without stale cells.
    await patch(s1.id, { name: "Pan Screw #10-24 3 in" });
    const staleRead = await readProductCatalog(ctx.db, fasteners.id);
    expect(staleRead.tables[0]!.title).toBe("Machine screws");
    expect(staleRead.tables[0]!.specColumns).toEqual([]);
    expect(staleRead.tables[0]!.rows[0]!.specs).toEqual({});

    const home = await readProductCatalogHome(ctx.db);
    const parentNode = home.categories.find((c) => c.id === parent.shortcode)!;
    expect(parentNode.productCount).toBe(3);
    expect(parentNode.coverUrls).toHaveLength(1);
    expect(parentNode.children[0]!.tableTitles).toEqual([
      "Machine screws",
      "Wood screws",
    ]);
  });

  it("writes category whole-or-nothing under lock (A), keeps sticky layout, and handles category changes", async () => {
    const catA = await category("Screws");
    const catB = await category("Nuts");
    const p1 = await item("Pan Screw #8-32 1 in", catA.id, { size: "1 in" });
    const p2 = await item("Wood Screw 2 in", catA.id, { size: "2 in" });

    await layoutCatalog(
      ctx.db,
      ctx.actor,
      { dryRun: false, categoryIds: [catA.shortcode] },
      fastenerPorts,
    );
    const before = await readProductCatalog(ctx.db, catA.id);

    // A: If a Product changes while relayout is asking, NOTHING writes for the category
    // (no table replaced, no unaffected Product dropped to null via ON DELETE SET NULL).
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
    const racingRelayout = await layoutCatalog(
      ctx.db,
      ctx.actor,
      { dryRun: false, categoryIds: [catA.shortcode], relayout: true },
      {
        layout: evolving.layout,
        rows: async (db, c, t, prods, r) => {
          await patch(p1.id, { name: "Pan Screw #8-32 1 in Revised" });
          return evolving.rows(db, c, t, prods, r);
        },
      },
    );
    expect(racingRelayout.changed).toBe(0);
    expect(racingRelayout.categories).toEqual([]);
    expect(racingRelayout.failures).toHaveLength(1);
    // p2 kept its original tableId intact!
    const [p2Entry] = await getDb(ctx.db)
      .select()
      .from(productCatalogEntry)
      .where(eq(productCatalogEntry.productId, p2.id));
    expect(p2Entry!.tableId).not.toBeNull();
    expect(
      (await readProductCatalog(ctx.db, catA.id)).tables.map((t) => t.title),
    ).toEqual(before.tables.map((t) => t.title));

    // Sticky run adds column & table without renaming or dropping existing ones.
    const beforeTables = await getDb(ctx.db)
      .select()
      .from(catalogTable)
      .where(eq(catalogTable.categoryId, catA.id));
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
      beforeTables.find((t) => t.title === "Machine screws")!.id,
    );

    // Relayout whose rows fail writes nothing.
    const shown = await readProductCatalog(ctx.db, catA.id);
    const failedRelayout = await layoutCatalog(
      ctx.db,
      ctx.actor,
      { dryRun: false, categoryIds: [catA.shortcode], relayout: true },
      {
        layout: evolving.layout,
        rows: () => Promise.reject(new Error("no answer")),
      },
    );
    expect(failedRelayout).toMatchObject({ changed: 0, categories: [] });
    expect(await readProductCatalog(ctx.db, catA.id)).toEqual(shown);

    // Category change moves p1 immediately to catB's Other; upkeep clears foreign table.
    await patch(p1.id, { categoryId: catB.id });
    expect((await readProductCatalog(ctx.db, catB.id)).tables[0]!.title).toBe(
      "Other",
    );
    expect(await placeCatalogProduct(ctx.db, p1.id, fastenerPorts)).toBe(true);
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(productCatalogEntry)
          .where(eq(productCatalogEntry.productId, p1.id))
      )[0]!.tableId,
    ).toBeNull();
  });

  it("shows a Product's stated attributes over parsed cells, through rebuilds", async () => {
    const cat = await category("Stated Cat");
    const maker = await brand("Stated Forge");
    const screw = await item("Pan Screw #8-32 1 in", cat.id, {
      brandId: maker,
    });
    const id = screw.id;
    await updateProduct(
      ctx.db,
      id,
      { attributes: { thread: "#10-24", finishColor: "Brass" } },
      ctx.actor,
    );
    for (const _rebuild of [1, 2]) {
      await layoutCatalog(
        ctx.db,
        ctx.actor,
        { dryRun: false, categoryIds: [cat.shortcode] },
        fastenerPorts,
      );
      const [table] = (await readProductCatalog(ctx.db, cat.id)).tables;
      expect(table!.specColumns.map(({ key }) => key)).toEqual([
        "thread",
        "length",
        "finishColor",
      ]);
      expect(table!.rows[0]!.specs).toMatchObject({
        thread: { text: "#10-24" },
        length: { text: "1 in" },
        finishColor: { text: "Brass" },
      });
    }
  });

  it("undoes per category in order, out of order, and with upkeep in between (B)", async () => {
    const cat = await category("Undo Cat");
    const maker = await brand("BrassCo");
    const p1 = await item("Pan Screw #8-32 1 in", cat.id, { brandId: maker });
    const p2 = await item("Pan Screw #8-32 2 in", cat.id, { brandId: maker });
    const groupKey = crypto.randomUUID();
    await getDb(ctx.db)
      .insert(productCatalogEntry)
      .values([
        {
          productId: p1.id,
          groupKey,
          facts: { size: { value: "1 in", from: "name" } },
          factsHash: "keep-group",
        },
        {
          productId: p2.id,
          groupKey,
          facts: { size: { value: "2 in", from: "name" } },
          factsHash: "keep-group",
        },
      ]);

    const runA = await layoutCatalog(
      ctx.db,
      ctx.actor,
      { dryRun: false, categoryIds: [cat.shortcode] },
      fastenerPorts,
    );
    // P2 is already out of date when Run B starts; undo must not call it current.
    await getDb(ctx.db)
      .update(productCatalogEntry)
      .set({ cellsHash: "" })
      .where(eq(productCatalogEntry.productId, p2.id));
    const runB = await layoutCatalog(
      ctx.db,
      ctx.actor,
      { dryRun: false, categoryIds: [cat.shortcode] },
      {
        layout: async () => ({
          layout: {
            tables: [
              {
                title: "Machine screws",
                columns: [{ key: "head", label: "Head", kind: "text" }],
              },
            ],
          },
          answerHash: "layout-b",
        }),
        rows: async (_db, _c, tables, prods) => ({
          rows: {
            rows: prods.map((_p, i) => ({
              item: i + 1,
              table: tables.findIndex((t) => t.title === "Machine screws") + 1,
              cells: [
                { key: "head", value: "Pan" },
                { key: "thread", value: "#8-32" },
              ],
            })),
          },
          answerHash: "rows-b",
        }),
      },
    );

    // Upkeep places a new Product P3 using Run B's added `head` column.
    const p3 = await item("Pan Screw #8-32 3 in", cat.id, { brandId: maker });
    await placeCatalogProduct(ctx.db, p3.id, {
      layout: fastenerPorts.layout,
      rows: async () => ({
        rows: {
          rows: [{ item: 1, table: 1, cells: [{ key: "head", value: "Pan" }] }],
        },
        answerHash: "upkeep-p3",
      }),
    });

    // Out of order: Undo A while B's added column is present -> skipped!
    const outOfOrder = await undoCatalogLayout(ctx.db, ctx.actor, {
      runId: runA.runId!,
      dryRun: false,
    });
    expect(outOfOrder.categoriesRestored).toEqual([]);
    expect(outOfOrder.categoriesSkipped).toEqual([
      { id: cat.shortcode, name: cat.name, reason: "tables_changed_since" },
    ]);

    // In order: Undo B first -> restores A's tables, restores P1 & P2, clears P3!
    const undoneB = await undoCatalogLayout(ctx.db, ctx.actor, {
      runId: runB.runId!,
      dryRun: false,
    });
    expect(undoneB).toEqual({
      dryRun: false,
      categoriesRestored: [{ id: cat.shortcode, name: cat.name }],
      categoriesSkipped: [],
      productsRestored: 2,
      productsCleared: 1,
    });
    const [p3AfterB] = await getDb(ctx.db)
      .select()
      .from(productCatalogEntry)
      .where(eq(productCatalogEntry.productId, p3.id));
    expect(p3AfterB!.tableId).toBeNull();
    expect(p3AfterB!.cells).toEqual({});
    expect(p3AfterB!.cellsHash).toBe("");

    const [p2AfterB] = await getDb(ctx.db)
      .select()
      .from(productCatalogEntry)
      .where(eq(productCatalogEntry.productId, p2.id));
    expect(p2AfterB!.tableId).not.toBeNull();
    expect(p2AfterB!.cellsHash).toBe("");

    // Now Undo A succeeds -> removes all tables, closes gate, leaves group intact!
    const undoneA = await undoCatalogLayout(ctx.db, ctx.actor, {
      runId: runA.runId!,
      dryRun: false,
    });
    expect(undoneA.categoriesRestored).toHaveLength(1);
    expect(await automaticCatalogPlacementOpen(ctx.db)).toBe(false);
    expect(
      await getDb(ctx.db)
        .select()
        .from(catalogTable)
        .where(eq(catalogTable.categoryId, cat.id)),
    ).toHaveLength(0);
    const [p1AfterA] = await getDb(ctx.db)
      .select()
      .from(productCatalogEntry)
      .where(eq(productCatalogEntry.productId, p1.id));
    expect(p1AfterA!.groupKey).toBe(groupKey);
    expect(p1AfterA!.factsHash).toBe("keep-group");
  });

  it("places a group together after an undo that restores it split, and closes the gate after every undo", async () => {
    const cat = await category("Undo Split");
    const maker = await brand("Splitwell");
    const pan = await item("Pan Screw 1 in", cat.id, { brandId: maker });
    const wood = await item("Wood Screw 2 in", cat.id, { brandId: maker });
    const layout = (categoryId: string, ports = fastenerPorts) =>
      layoutCatalog(
        ctx.db,
        ctx.actor,
        { dryRun: false, categoryIds: [categoryId] },
        ports,
      );
    const undo = (runId: string | null) =>
      undoCatalogLayout(ctx.db, ctx.actor, { runId: runId!, dryRun: false });
    const a = await layout(cat.shortcode);
    const b = await layout(cat.shortcode, {
      ...fastenerPorts,
      layout: async () => ({
        layout: {
          tables: [
            {
              title: "Wood screws",
              columns: [{ key: "drive", label: "Drive", kind: "text" }],
            },
          ],
        },
        answerHash: "adds-drive",
      }),
    });
    await correctProductGroup(ctx.db, ctx.actor, wood.id, {
      kind: "with",
      productId: pan.id,
    });
    expect((await undo(b.runId)).categoriesRestored).toHaveLength(1);
    expect((await readProductCatalog(ctx.db, cat.id)).tables).toHaveLength(2);
    await placeAwaitingProductsPage(
      ctx.db,
      { afterId: null },
      undefined,
      fastenerPorts,
    );
    expect((await readProductCatalog(ctx.db, cat.id)).tables).toHaveLength(1);

    // A Product placed by one Run, moved, then seen by another Run.
    const next = await category("Moved To");
    await patch(pan.id, { categoryId: next.id });
    await placeCatalogProduct(ctx.db, pan.id, fastenerPorts);
    const c = await layout(next.shortcode);
    await undo(a.runId);
    await undo(c.runId);
    expect(await automaticCatalogPlacementOpen(ctx.db)).toBe(false);
  });

  it("asks again only for bad or missing items, forcing just a repeated question, and fails if still invalid (C)", async () => {
    const cat = await category("Retry Cat");
    const p1 = await item("Pan Screw #8-32 1 in", cat.id);
    const p2 = await item("Pan Screw #8-32 2 in", cat.id);
    const p3 = await item("Wood Screw 3 in", cat.id);

    const calls: { names: string[]; force: boolean }[] = [];
    const partialBadPorts: CatalogTablePorts = {
      layout: fastenerPorts.layout,
      rows: async (_db, _c, _t, prods, _r, opts) => {
        calls.push({
          names: prods.map((p) => p.name),
          force: Boolean(opts?.force),
        });
        if (prods.length === 3) {
          // Item 1 valid, item 2 missing, item 3 invalid table 99.
          return {
            rows: {
              rows: [
                { item: 1, table: 1, cells: [] },
                { item: 3, table: 99, cells: [] },
              ],
            },
            answerHash: "bad-first",
          };
        }
        return {
          rows: {
            rows: prods.map((_, i) => ({ item: i + 1, table: 1, cells: [] })),
          },
          answerHash: "good-retry",
        };
      },
    };

    const ok = await layoutCatalog(
      ctx.db,
      ctx.actor,
      { dryRun: false, categoryIds: [cat.shortcode] },
      partialBadPorts,
    );
    expect(ok.failures).toEqual([]);
    expect(ok.categories[0]!.placed).toBe(3);
    // The smaller question is a new one, so its stored answer can be reused.
    expect(calls.map(({ names, force }) => [names.length, force])).toEqual([
      [3, false],
      [2, false],
    ]);

    // If retry is still invalid (duplicate item), category fails and writes nothing.
    const cat2 = await category("Always Bad");
    await item("Pan Screw 1 in", cat2.id);
    const alwaysBad: CatalogTablePorts = {
      layout: fastenerPorts.layout,
      rows: async () => ({
        rows: {
          rows: [
            { item: 1, table: 1, cells: [] },
            { item: 1, table: 1, cells: [] },
          ],
        },
        answerHash: "dup",
      }),
    };
    const badRes = await layoutCatalog(
      ctx.db,
      ctx.actor,
      { dryRun: false, categoryIds: [cat2.shortcode] },
      alwaysBad,
    );
    expect(badRes.failures).toHaveLength(1);
    expect(
      await getDb(ctx.db)
        .select()
        .from(catalogTable)
        .where(eq(catalogTable.categoryId, cat2.id)),
    ).toHaveLength(0);

    // A relayout with no usable table keeps the tables there are.
    const forced: boolean[] = [];
    const emptied = await layoutCatalog(
      ctx.db,
      ctx.actor,
      { dryRun: false, categoryIds: [cat.shortcode], relayout: true },
      {
        ...fastenerPorts,
        layout: async (_db, _c, _p, _t, _r, opts) => {
          forced.push(Boolean(opts?.force));
          return { layout: { tables: [] }, answerHash: "empty" };
        },
      },
    );
    expect(forced).toEqual([false, true]);
    expect(emptied.failures).toHaveLength(1);
    expect((await readProductCatalog(ctx.db, cat.id)).tables[0]!.title).toBe(
      "Machine screws",
    );

    // Single upkeep also retries with force: true and recovers from a bad stored answer.
    const p4 = await item("Pan Screw #8-32 4 in", cat.id);
    let upkeepAttempts = 0;
    const singleRetry: CatalogTablePorts = {
      layout: fastenerPorts.layout,
      rows: async (_db, _c, _t, _p, _r, opts) => {
        upkeepAttempts += 1;
        if (!opts?.force)
          return {
            rows: { rows: [{ item: 1, table: 99, cells: [] }] },
            answerHash: "stale-bad",
          };
        return {
          rows: { rows: [{ item: 1, table: 1, cells: [] }] },
          answerHash: "forced-good",
        };
      },
    };
    expect(await placeCatalogProduct(ctx.db, p4.id, singleRetry)).toBe(true);
    expect(upkeepAttempts).toBe(2);
    expect(p1.id && p2.id && p3.id).toBeTruthy();
  });

  it("brings a group back into one table and settles (D), and repairs unbranded old facts (E)", async () => {
    const cat = await category("Group Sync");
    const maker = await brand("Ironworks");
    const p1 = await item("Bolt 1 in", cat.id, {
      brandId: maker,
      size: "1 in",
    });
    const p2 = await item("Wood Bolt 2 in", cat.id, {
      brandId: maker,
      size: "2 in",
    });

    await layoutCatalog(
      ctx.db,
      ctx.actor,
      { dryRun: false, categoryIds: [cat.shortcode] },
      fastenerPorts,
    );
    // p1 is in Machine screws, p2 is in Wood screws.
    expect(
      (await readProductCatalog(ctx.db, cat.id)).tables.map((t) => t.title),
    ).toEqual(["Machine screws", "Wood screws"]);

    const awaiting = () =>
      productsAwaitingPlacement(ctx.db, null, 20, {
        groups: false,
        catalog: true,
      });
    expect(await awaiting()).toEqual([]);

    // D: once grouped, only the one in the later table has to move.
    await correctProductGroup(ctx.db, ctx.actor, p2.id, {
      kind: "with",
      productId: p1.id,
    });
    expect(await awaiting()).toEqual([p2.id]);
    const pass1 = await placeAwaitingProductsPage(
      ctx.db,
      { afterId: null },
      undefined,
      fastenerPorts,
    );
    expect(pass1.placed).toBe(1);
    expect((await readProductCatalog(ctx.db, cat.id)).tables).toHaveLength(1);
    expect(await awaiting()).toEqual([]);
    const pass2 = await placeAwaitingProductsPage(
      ctx.db,
      { afterId: null },
      undefined,
      fastenerPorts,
    );
    expect(pass2.placed).toBe(0);

    // The same when one of them was left out of every table.
    await getDb(ctx.db)
      .update(productCatalogEntry)
      .set({ tableId: null, cells: {} })
      .where(eq(productCatalogEntry.productId, p1.id));
    expect(await awaiting()).toEqual([p1.id]);
    expect(await placeCatalogProduct(ctx.db, p1.id, fastenerPorts)).toBe(true);
    expect(await awaiting()).toEqual([]);

    // Merge discards the loser and leaves nothing split.
    const dup = await item("Bolt 1 in dup", cat.id, { brandId: maker });
    await placeCatalogProduct(ctx.db, dup.id, fastenerPorts);
    await mergeProducts(
      ctx.db,
      {
        keepId: parseShortcodeFor("product", p1.shortcode),
        mergeIds: [parseShortcodeFor("product", dup.shortcode)],
      },
      ctx.actor,
    );
    const afterMerge = await getDb(ctx.db).select().from(productCatalogEntry);
    expect(afterMerge.map((e) => e.productId)).not.toContain(dup.id);
    expect((await readProductCatalog(ctx.db, cat.id)).tables).toHaveLength(1);

    // E: Unbranded Product with old facts and empty factsHash is still repaired.
    const unbranded = await item("Plain Jar", null, { brandId: null });
    await getDb(ctx.db)
      .insert(productCatalogEntry)
      .values({
        productId: unbranded.id,
        groupKey: null,
        facts: { amount: { value: "8 oz", from: "name" } },
        factsHash: "",
        runId: (
          await getDb(ctx.db)
            .select({ runId: catalogTable.runId })
            .from(catalogTable)
        )[0]!.runId,
      });
    expect(
      await productsAwaitingPlacement(ctx.db, null, 20, {
        groups: true,
        catalog: false,
      }),
    ).toContain(unbranded.id);
    expect(await placeProduct(ctx.db, unbranded.id)).toBe(true);
    const [repaired] = await getDb(ctx.db)
      .select()
      .from(productCatalogEntry)
      .where(eq(productCatalogEntry.productId, unbranded.id));
    expect(repaired!.facts).toEqual({});
    expect(repaired!.factsHash).not.toBe("");

    // Delete products + empty category cascades tables cleanly.
    await deleteProducts(ctx.db, [p1.id, p2.id, unbranded.id], ctx.actor);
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

  it("stops paging at timeout, keeps cursor on last completed category, and finishes large category via stored answers (G)", async () => {
    const cat = await category("Large Cat");
    for (let i = 0; i < 50; i++) {
      await item(`Pan Screw #8-32 ${(i % 4) + 1} in #${i}`, cat.id);
    }
    // Simulated Answer store: uncached batch sleeps 35ms, cached returns immediately.
    const answerCache = new Map<
      string,
      Awaited<ReturnType<CatalogTablePorts["rows"]>>
    >();
    const slowCachedPorts: CatalogTablePorts = {
      layout: fastenerPorts.layout,
      rows: async (db, c, tables, prods, r, opts) => {
        const key = prods.map((p) => p.name).join("|");
        if (!opts?.force && answerCache.has(key)) return answerCache.get(key)!;
        await new Promise((resolve) => setTimeout(resolve, 35));
        const res = await fastenerPorts.rows(db, c, tables, prods, r, opts);
        answerCache.set(key, res);
        return res;
      },
    };

    // Call 1 runs out of time after the first wave of batches: retrySamePage = true, nothing written.
    const call1 = await layoutCatalog(
      ctx.db,
      ctx.actor,
      { dryRun: false, categoryIds: [cat.shortcode], batchSize: 100 },
      slowCachedPorts,
      20,
    );
    expect(call1.retrySamePage).toBe(true);
    expect(call1.remaining).toBe(50);
    expect(call1.nextAfterCategoryId).toBeNull();
    expect(call1.categories).toEqual([]);
    expect(answerCache.size).toBeGreaterThan(0);

    // Call 2 reuses stored answers and finishes within a small budget!
    const call2 = await layoutCatalog(
      ctx.db,
      ctx.actor,
      { dryRun: false, categoryIds: [cat.shortcode], batchSize: 100 },
      slowCachedPorts,
      100,
    );
    expect(call2.retrySamePage).toBe(false);
    expect(call2.remaining).toBe(0);
    expect(call2.failures).toEqual([]);
    expect(call2.categories[0]!.placed).toBe(50);

    // Two-category page where cat1 finishes and cat2 times out: cursor stays on cat1.
    const c1 = await category("Page A");
    const c2 = await category("Page B");
    await item("Pan Screw 1 in", c1.id);
    await item("Pan Screw 2 in", c2.id);
    const [first, second] = [c1, c2].sort((a, b) => (a.id < b.id ? -1 : 1));
    let rowCalls = 0;
    const stopOnSecond: CatalogTablePorts = {
      layout: fastenerPorts.layout,
      rows: async (db, name, tables, prods, r, opts) => {
        rowCalls += 1;
        if (rowCalls === 1)
          await new Promise((resolve) => setTimeout(resolve, 30));
        return fastenerPorts.rows(db, name, tables, prods, r, opts);
      },
    };
    const paged = await layoutCatalog(
      ctx.db,
      ctx.actor,
      {
        dryRun: true,
        categoryIds: [first!.shortcode, second!.shortcode],
        batchSize: 50,
      },
      stopOnSecond,
      20,
    );
    expect(paged.categories.map((c) => c.id)).toEqual([first!.shortcode]);
    expect(paged.nextAfterCategoryId).toBe(first!.shortcode);
    expect(paged.retrySamePage).toBe(false);
    expect(paged.remaining).toBe(1);
  });

  it("reruns without relayout to add tables for unplaced products, hides empty tables on reads, and undoes the second run cleanly", async () => {
    const parent = await category("Workshop");
    const fasteners = await category("Mixed Fasteners", parent.id);
    const maker = await brand("Atlas Hardware");

    const s1 = await item("Pan Screw #8-32 1 in", fasteners.id, {
      brandId: maker,
      size: "1 in",
    });
    const s2 = await item("Pan Screw #8-32 2 in", fasteners.id, {
      brandId: maker,
      size: "2 in",
    });
    await item("Wood Screw 2 in", fasteners.id, {
      brandId: maker,
      size: "2 in",
    });
    const clip1 = await item("Unplaced Anchor Clip 1/4 in", fasteners.id, {
      brandId: maker,
      size: "1/4 in",
    });
    const clip2 = await item("Unplaced Anchor Clip 3/8 in", fasteners.id, {
      brandId: maker,
      size: "3/8 in",
    });

    const groupKey = crypto.randomUUID();
    await getDb(ctx.db)
      .insert(productCatalogEntry)
      .values([
        {
          productId: s1.id,
          groupKey,
          facts: { size: { value: "1 in", from: "name" } },
          factsHash: "grp-v1",
        },
        {
          productId: s2.id,
          groupKey,
          facts: { size: { value: "2 in", from: "name" } },
          factsHash: "grp-v1",
        },
      ]);

    // Run 1: initial layout leaves the Anchor Clips unplaced (Other).
    let run1Seen: {
      products: readonly { name: string; unplaced?: boolean }[];
      existingCount: number;
    } | null = null;
    const run1 = await layoutCatalog(
      ctx.db,
      ctx.actor,
      { dryRun: false, categoryIds: [fasteners.shortcode] },
      {
        layout: async (db, cat, products, existingTables, runId, opts) => {
          run1Seen = { products, existingCount: existingTables.length };
          return fastenerPorts.layout(
            db,
            cat,
            products,
            existingTables,
            runId,
            opts,
          );
        },
        rows: fastenerPorts.rows,
      },
    );
    expect(run1.runId).not.toBeNull();
    expect(run1Seen!.existingCount).toBe(0);
    expect(run1Seen!.products.every((p) => !p.unplaced)).toBe(true);

    const tablesAfterRun1 = await getDb(ctx.db)
      .select()
      .from(catalogTable)
      .where(eq(catalogTable.categoryId, fasteners.id));
    const catalogAfterRun1 = await readProductCatalog(ctx.db, fasteners.id);
    const homeAfterRun1 = await readProductCatalogHome(ctx.db);
    expect(catalogAfterRun1.tables.map((t) => t.title)).toEqual([
      "Machine screws",
      "Wood screws",
      "Other",
    ]);

    // Run 2 (relayout: false): marks unplaced products, adds a table for them plus an empty table.
    let run2Seen: {
      products: readonly { name: string; unplaced?: boolean }[];
      existingTitles: string[];
    } | null = null;
    const run2Ports: CatalogTablePorts = {
      layout: async (_db, _cat, products, existingTables) => {
        run2Seen = {
          products,
          existingTitles: existingTables.map((t) => t.title),
        };
        return {
          layout: {
            tables: [
              ...existingTables.map((t) => ({
                title: t.title,
                columns: [...t.columns],
              })),
              {
                title: "Anchor clips",
                columns: [{ key: "size", label: "Size", kind: "length" }],
              },
              {
                title: "Empty brackets",
                columns: [{ key: "size", label: "Size", kind: "length" }],
              },
            ],
          },
          answerHash: "layout-v2",
        };
      },
      rows: async (db, cat, tables, products, runId, opts) => ({
        rows: {
          rows: products.map((p, i) => {
            if (p.name.includes("Anchor Clip")) {
              const idx = tables.findIndex((t) => t.title === "Anchor clips");
              return {
                item: i + 1,
                table: idx + 1,
                cells: p.size ? [{ key: "size", value: p.size }] : [],
              };
            }
            const want = p.name.toLowerCase().includes("wood")
              ? "Wood screws"
              : "Machine screws";
            const idx = tables.findIndex((t) => t.title === want);
            const len = /(\d+(?:-\d+\/\d+)?\s*(?:in|mm))/iu.exec(p.name)?.[1];
            const thd = /(#\d+-\d+|M\d+)/iu.exec(p.name)?.[1];
            return {
              item: i + 1,
              table: idx + 1,
              cells: [
                ...(thd ? [{ key: "thread", value: thd }] : []),
                ...(len ? [{ key: "length", value: len }] : []),
              ],
            };
          }),
        },
        answerHash: `rows-v2-${db ? cat.length : 0}-${runId ?? ""}-${opts?.force ? 1 : 0}`,
      }),
    };

    const run2 = await layoutCatalog(
      ctx.db,
      ctx.actor,
      { dryRun: false, categoryIds: [fasteners.shortcode], relayout: false },
      run2Ports,
    );
    expect(run2.runId).not.toBeNull();
    expect(run2Seen!.existingTitles).toEqual(["Machine screws", "Wood screws"]);
    expect(
      run2Seen!.products.filter((p) => p.unplaced).map((p) => p.name),
    ).toEqual(["Unplaced Anchor Clip 1/4 in", "Unplaced Anchor Clip 3/8 in"]);
    expect(
      run2Seen!.products.filter((p) => !p.unplaced).map((p) => p.name),
    ).toEqual([
      "Pan Screw #8-32 1 in",
      "Pan Screw #8-32 2 in",
      "Wood Screw 2 in",
    ]);

    // Existing tables kept their ids, titles, columns and positions; new tables appended.
    const tablesAfterRun2 = (
      await getDb(ctx.db)
        .select()
        .from(catalogTable)
        .where(eq(catalogTable.categoryId, fasteners.id))
    ).sort((a, b) => a.position - b.position);
    expect(tablesAfterRun2.map((t) => t.title)).toEqual([
      "Machine screws",
      "Wood screws",
      "Anchor clips",
      "Empty brackets",
    ]);
    for (const prev of tablesAfterRun1) {
      const kept = tablesAfterRun2.find((t) => t.id === prev.id);
      expect(kept).toBeDefined();
      expect(kept!.title).toBe(prev.title);
      expect(kept!.columns).toEqual(prev.columns);
      expect(kept!.position).toBe(prev.position);
    }

    // Zero-product table ("Empty brackets") stays in DB but is hidden on both category and Catalog home reads.
    const catalogAfterRun2 = await readProductCatalog(ctx.db, fasteners.id);
    expect(catalogAfterRun2.tables.map((t) => t.title)).toEqual([
      "Machine screws",
      "Wood screws",
      "Anchor clips",
    ]);
    expect(
      catalogAfterRun2.tables
        .find((t) => t.title === "Anchor clips")!
        .rows.map((r) => r.id)
        .sort(),
    ).toEqual([clip1.shortcode, clip2.shortcode].sort());

    const homeAfterRun2 = await readProductCatalogHome(ctx.db);
    const childAfterRun2 = homeAfterRun2.categories
      .find((c) => c.id === parent.shortcode)!
      .children.find((c) => c.id === fasteners.shortcode)!;
    expect(childAfterRun2.tableTitles).toEqual([
      "Machine screws",
      "Wood screws",
      "Anchor clips",
    ]);

    // Undo Run 2: added tables removed, Run 1 layout and placements completely intact.
    const undone = await undoCatalogLayout(ctx.db, ctx.actor, {
      runId: run2.runId!,
      dryRun: false,
    });
    expect(undone).toEqual({
      dryRun: false,
      categoriesRestored: [{ id: fasteners.shortcode, name: fasteners.name }],
      categoriesSkipped: [],
      productsRestored: 5,
      productsCleared: 0,
    });

    const tablesAfterUndo = (
      await getDb(ctx.db)
        .select()
        .from(catalogTable)
        .where(eq(catalogTable.categoryId, fasteners.id))
    ).sort((a, b) => a.position - b.position);
    expect(
      tablesAfterUndo.map(({ id, title, columns, position, runId }) => ({
        id,
        title,
        columns,
        position,
        runId,
      })),
    ).toEqual(
      [...tablesAfterRun1]
        .sort((a, b) => a.position - b.position)
        .map(({ id, title, columns, position, runId }) => ({
          id,
          title,
          columns,
          position,
          runId,
        })),
    );
    expect(await readProductCatalog(ctx.db, fasteners.id)).toEqual(
      catalogAfterRun1,
    );
    expect(await readProductCatalogHome(ctx.db)).toEqual(homeAfterRun1);
    expect(await automaticCatalogPlacementOpen(ctx.db)).toBe(true);

    // Moving or deleting a table's only product hides that table on Catalog home without deleting its row.
    const otherCat = await category("Other Hardware");
    const wood = (await readProductCatalog(ctx.db, fasteners.id)).tables.find(
      (t) => t.title === "Wood screws",
    )!;
    const woodRow = (
      await getDb(ctx.db)
        .select()
        .from(productCatalogEntry)
        .where(
          eq(
            productCatalogEntry.tableId,
            tablesAfterUndo.find((t) => t.title === "Wood screws")!.id,
          ),
        )
    )[0]!;
    expect(wood.rows).toHaveLength(1);
    await patch(woodRow.productId, { categoryId: otherCat.id });
    const homeAfterMove = await readProductCatalogHome(ctx.db);
    const childAfterMove = homeAfterMove.categories
      .find((c) => c.id === parent.shortcode)!
      .children.find((c) => c.id === fasteners.shortcode)!;
    expect(childAfterMove.tableTitles).toEqual(["Machine screws"]);
    expect(
      await getDb(ctx.db)
        .select()
        .from(catalogTable)
        .where(eq(catalogTable.categoryId, fasteners.id)),
    ).toHaveLength(2);
  });
});
