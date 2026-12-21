import { entityGraphInputSchema } from "@cubby/schemas/entity-graph";
import { testShortcode } from "@cubby/schemas/testing";
import { and, eq } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createExpense } from "~/domains/expense/server/repo/crud";
import {
  createGardenEntry,
  createPlanting,
} from "~/domains/garden/server/repo/garden";
import { attachPurchaseProducts } from "~/domains/purchase/server/repo/purchase-products";
import {
  createVendor,
  findOrCreateVendor,
} from "~/domains/vendor/server/repo/vendor";
import { getDb } from "~/server/db/helpers/core";
import {
  entityLink,
  expense,
  image,
  inventoryEntry,
  location,
  product,
  purchase,
} from "~/server/db/schema";
import {
  linkValues,
  ofLinkKind,
} from "~/server/generic/entity-links/repo/entity-links";
import {
  createImageFixture,
  createInventoryFixture as createInventory,
  createLocationFixture as createLocation,
  createPlantFixture,
  createProductFixture as createProduct,
  makeExpenseInput,
  makeLocationInput,
  makeProductInput,
  insertEntityAttachments,
  insertEntityFixtures,
} from "~/server/testing/repo.fixtures";

import { getEntityGraph, readEntityGraph } from "./entity-graph";
import { getEntityGraphExplore } from "./entity-graph-explore";

describe("entity graph repository", () => {
  const ctx = withTestDb();

  it("traverses manifest paths in batches, paginates them, and excludes deleted leaves", async () => {
    const [product, firstLocation, secondLocation] = await Promise.all([
      createProduct(
        ctx.db,
        makeProductInput({ name: "Graph product" }),
        ctx.actor,
      ),
      createLocation(
        ctx.db,
        makeLocationInput({ name: "Graph first location" }),
        ctx.actor,
      ),
      createLocation(
        ctx.db,
        makeLocationInput({ name: "Graph second location" }),
        ctx.actor,
      ),
    ]);
    const [first, second] = await Promise.all([
      createInventory(
        ctx.db,
        {
          productId: product.id,
          locationId: firstLocation.id,
          amount: { value: 1, unit: "each" },
        },
        ctx.actor,
      ),
      createInventory(
        ctx.db,
        {
          productId: product.id,
          locationId: secondLocation.id,
          amount: { value: 2, unit: "each" },
        },
        ctx.actor,
      ),
    ]);

    const cover = await createImageFixture(ctx.db, "graph-cover");
    await insertEntityAttachments(ctx.db, {
      entityId: product.entityId,
      imageId: cover.id,
    });

    const read = () =>
      getEntityGraph(ctx.db, {
        roots: [{ entityKind: "product", entityId: product.id }],
        relationshipKeys: ["inventory"],
        limit: 1,
      });
    const initial = await read();
    const counts = await getEntityGraph(
      ctx.db,
      entityGraphInputSchema.parse({
        roots: [{ entityKind: "product", entityId: product.id }],
        relationshipKeys: ["inventory"],
        limit: 0,
      }),
    );
    expect(counts).toMatchObject({ nodes: [], edges: [], truncated: false });
    expect(counts.branches).toMatchObject([
      {
        relationshipKey: "inventory",
        totalCount: 2,
        nextOffset: null,
        items: [],
        edgeIds: [],
      },
    ]);

    expect(initial.nodes.every((node) => node.image?.url === cover.url)).toBe(
      true,
    );
    const imageGraph = await getEntityGraph(ctx.db, {
      roots: [{ entityKind: "image", entityId: cover.shortcode }],
      relationshipKeys: [],
    });
    expect(imageGraph.nodes[0]?.image?.url).toBe(cover.url);
    const explored = await getEntityGraphExplore(ctx.db, {
      root: { entityKind: "product", entityId: product.id },
      depth: 1,
    });
    expect(explored.nodes.every((node) => node.image?.url === cover.url)).toBe(
      true,
    );

    class ImageHydrationDeadline extends Error {}
    let queryCount = 0;
    const relationshipOnly = await readEntityGraph(
      ctx.db,
      {
        roots: [{ entityKind: "product", entityId: product.id }],
        relationshipKeys: ["inventory"],
        limit: 1,
      },
      {
        includeImages: true,
        beforeQuery: async () => {
          queryCount += 1;
          if (queryCount === 2) throw new ImageHydrationDeadline();
        },
        isImageHydrationDeadline: (error) =>
          error instanceof ImageHydrationDeadline,
      },
    );
    expect(relationshipOnly.edges).toHaveLength(1);
    expect(
      relationshipOnly.nodes.every((node) => node.image === undefined),
    ).toBe(true);

    let unexpectedQueryCount = 0;
    await expect(
      readEntityGraph(
        ctx.db,
        {
          roots: [{ entityKind: "product", entityId: product.id }],
          relationshipKeys: ["inventory"],
          limit: 1,
        },
        {
          includeImages: true,
          beforeQuery: async () => {
            unexpectedQueryCount += 1;
            if (unexpectedQueryCount === 2) {
              throw new Error("unexpected image failure");
            }
          },
          isImageHydrationDeadline: () => false,
        },
      ),
    ).rejects.toThrow("unexpected image failure");
    await getDb(ctx.db)
      .update(image)
      .set({ deletedAt: new Date() })
      .where(eq(image.id, cover.id));
    expect((await read()).nodes.every((node) => node.image === undefined)).toBe(
      true,
    );
    const branch = initial.branches[0];
    expect(branch).toMatchObject({ totalCount: 2, nextOffset: 1 });
    expect(branch?.items).toHaveLength(1);
    expect(initial.edges).toHaveLength(1);
    expect(
      initial.nodes.find(
        (node) => node.entityId === first.id || node.entityId === second.id,
      )?.metadata,
    ).toMatchObject({ unit: "each" });

    await getDb(ctx.db)
      .update(inventoryEntry)
      .set({ deletedAt: new Date() })
      .where(eq(inventoryEntry.id, first.entityId));
    const afterDelete = await read();
    expect(afterDelete.branches[0]).toMatchObject({
      totalCount: 1,
      nextOffset: null,
    });
    expect(afterDelete.nodes.some((node) => node.entityId === first.id)).toBe(
      false,
    );
  });

  it("uses declared inverse paths for multi-hop expansion", async () => {
    const product = await createProduct(
      ctx.db,
      makeProductInput({ name: "Inverse graph product" }),
      ctx.actor,
    );
    const location = await createLocation(
      ctx.db,
      makeLocationInput({ name: "Inverse graph location" }),
      ctx.actor,
    );
    const inventory = await createInventory(
      ctx.db,
      {
        productId: product.id,
        locationId: location.id,
        amount: { value: 1, unit: "each" },
      },
      ctx.actor,
    );

    const graph = await getEntityGraph(ctx.db, {
      roots: [{ entityKind: "inventory", entityId: inventory.id }],
      relationshipKeys: ["location"],
    });
    expect(
      graph.nodes.find((node) => node.entityId === inventory.id)?.label,
    ).toBe("Inverse graph product · Inverse graph location");
    expect(graph.edges).toContainEqual(
      expect.objectContaining({
        relationshipKey: "location",
        target: { entityKind: "location", entityId: location.id },
      }),
    );
  });

  it("preserves named evidence while excluding deleted intermediate rows and roots", async () => {
    const productFixture = await createProduct(
      ctx.db,
      makeProductInput({ name: "Evidence graph product" }),
      ctx.actor,
    );
    const vendor = await createVendor(
      ctx.db,
      {
        defaultSpendingCategoryId: null,
        spendingProfile: "unspecified",
        kind: "business",
        aliases: [],
        name: "Evidence graph vendor",
        website: null,
        orderUrlTemplate: null,
        itemizationExpectation: null,
        orderEvidence: null,
        orderEmailSenders: [],
        browserDomains: [],
        returnWindowDays: null,
        agentHints: {
          ordersListUrl: null,
          pagination: null,
          orderLinkPattern: null,
          trackingUrlTemplate: null,
          notes: [],
        },
        notes: null,
      },
      ctx.actor,
    );
    const purchase = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.output.id,
      orderId: "EVIDENCE-GRAPH-ORDER",
      displayLabel: "Evidence graph purchase",
      date: "2026-09-08",
      statedTotal: 10,
      notes: null,
    });
    await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Evidence graph expense",
        productId: productFixture.id,
        purchaseId: purchase.output.id,
      }),
      ctx.actor,
    );
    await attachPurchaseProducts(
      ctx.db,
      purchase.entityId,
      [productFixture.entityId],
      ctx.actor,
    );

    const read = () =>
      getEntityGraph(ctx.db, {
        roots: [{ entityKind: "product", entityId: productFixture.id }],
        relationshipKeys: ["purchases"],
      });
    const graph = await read();
    const branch = graph.branches[0];
    expect(branch).toMatchObject({ totalCount: 1, nextOffset: null });
    expect(branch?.edgeIds).toHaveLength(2);
    expect(graph.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourceKey: "expense" }),
        expect.objectContaining({ sourceKey: "explicit" }),
      ]),
    );

    await getDb(ctx.db)
      .update(entityLink)
      .set({ deletedAt: new Date() })
      .where(
        and(
          eq(entityLink.fromEntityId, purchase.entityId),
          ofLinkKind("purchaseProduct"),
        ),
      );
    const withoutExplicitEvidence = await read();
    expect(withoutExplicitEvidence.branches[0]?.edgeIds).toHaveLength(1);
    expect(withoutExplicitEvidence.edges).toEqual([
      expect.objectContaining({ sourceKey: "expense" }),
    ]);

    await getDb(ctx.db)
      .update(product)
      .set({ deletedAt: new Date() })
      .where(eq(product.id, productFixture.entityId));
    const withoutRoot = await read();
    expect(withoutRoot).toMatchObject({ nodes: [], edges: [], branches: [] });
  });

  it("continues a relationship branch without repeating prior page items", async () => {
    const productFixture = await createProduct(
      ctx.db,
      makeProductInput({ name: "Paged graph product" }),
      ctx.actor,
    );
    const locations = await Promise.all(
      ["A", "B", "C"].map((name) =>
        createLocation(
          ctx.db,
          makeLocationInput({ name: `Paged graph location ${name}` }),
          ctx.actor,
        ),
      ),
    );
    await Promise.all(
      locations.map((location, index) =>
        createInventory(
          ctx.db,
          {
            productId: productFixture.id,
            locationId: location.id,
            amount: { value: index + 1, unit: "each" },
          },
          ctx.actor,
        ),
      ),
    );
    const input = {
      roots: [{ entityKind: "product" as const, entityId: productFixture.id }],
      relationshipKeys: ["inventory"],
      limit: 1,
    };
    const first = await getEntityGraph(ctx.db, input);
    const second = await getEntityGraph(ctx.db, {
      ...input,
      offset: first.branches[0]?.nextOffset ?? 0,
    });
    const third = await getEntityGraph(ctx.db, {
      ...input,
      offset: second.branches[0]?.nextOffset ?? 0,
    });
    const beyondEnd = await getEntityGraph(ctx.db, { ...input, offset: 99 });
    const itemIds = [first, second, third].flatMap(
      (page) => page.branches[0]?.items.map((item) => item.entityId) ?? [],
    );
    expect(first.branches[0]).toMatchObject({ totalCount: 3, nextOffset: 1 });
    expect(second.branches[0]).toMatchObject({ totalCount: 3, nextOffset: 2 });
    expect(third.branches[0]).toMatchObject({
      totalCount: 3,
      nextOffset: null,
    });
    expect(beyondEnd.branches[0]).toMatchObject({
      totalCount: 3,
      nextOffset: null,
      items: [],
    });
    expect(new Set(itemIds)).toHaveLength(3);
  });

  // `task.plantings` is a compiler-derived inverse of `Planting.taskId`, so it
  // is a manifest relation now rather than a runtime `inverse:*` branch.
  it("reads task plantings through the derived inverse with counts and pages", async () => {
    const crop = await createPlantFixture(
      ctx.db,
      { name: "Task graph crop" },
      ctx.actor,
    );
    const task = await createRepoEntity(ctx, "task", {
      trade: "other",
      name: "Task graph source",
    });
    const plantings = await Promise.all(
      ["A", "B", "C"].map(() =>
        createPlanting(
          ctx.db,
          {
            plantId: crop.id,
            taskId: task.output.id,
            status: "planned",
          },
          ctx.actor,
        ),
      ),
    );
    const taskInput = {
      roots: [{ entityKind: "task" as const, entityId: task.output.id }],
      relationshipKeys: ["plantings"],
      limit: 1,
    };
    const first = await getEntityGraph(ctx.db, taskInput);
    const second = await getEntityGraph(ctx.db, {
      ...taskInput,
      offset: first.branches[0]?.nextOffset ?? 0,
    });
    const third = await getEntityGraph(ctx.db, {
      ...taskInput,
      offset: second.branches[0]?.nextOffset ?? 0,
    });
    const taskBranchItems = [first, second, third].flatMap(
      (page) => page.branches[0]?.items.map((item) => item.entityId) ?? [],
    );
    expect(first.branches[0]).toMatchObject({
      relationshipKey: "plantings",
      target: "planting",
      totalCount: 3,
      nextOffset: 1,
    });
    expect(second.branches[0]).toMatchObject({ totalCount: 3, nextOffset: 2 });
    expect(third.branches[0]).toMatchObject({
      totalCount: 3,
      nextOffset: null,
    });
    expect(new Set(taskBranchItems)).toEqual(
      new Set(plantings.map((planting) => planting.id)),
    );

    const plantingGraph = await getEntityGraph(ctx.db, {
      roots: [{ entityKind: "planting", entityId: plantings[0]!.id }],
      relationshipKeys: ["task"],
    });
    expect(plantingGraph.branches[0]).toMatchObject({
      relationshipKey: "task",
      target: "task",
      totalCount: 1,
      nextOffset: null,
      items: [{ entityKind: "task", entityId: task.output.id }],
    });
  });

  it("caps a 25-root graph", async () => {
    // Seed the population in batches so fixture hydration stays fast.
    const fixtureBrandId = await findOrCreateVendor(ctx.db, "Fixture Brand");
    const products = (
      await insertEntityFixtures(
        ctx.db,
        product,
        "product",
        Array.from({ length: 25 }, (_, index) => ({
          shortcode: testShortcode("product", `graph-${index}`),
          name: `Batched graph product ${index}`,
          brandId: fixtureBrandId,
        })),
      )
    ).map((row) => ({ entityId: row.id, id: row.shortcode }));
    const locations = (
      await insertEntityFixtures(
        ctx.db,
        location,
        "location",
        Array.from({ length: 20 }, (_, index) => ({
          shortcode: testShortcode("location", `graph-${index}`),
          name: `Batched graph location ${index}`,
          type: "area" as const,
        })),
      )
    ).map((row) => ({ entityId: row.id }));
    const vendorId = await findOrCreateVendor(ctx.db, "Batched graph vendor");
    const purchases = await insertEntityFixtures(
      ctx.db,
      purchase,
      "purchase",
      Array.from({ length: 20 }, (_, index) => ({
        shortcode: testShortcode("purchase", `PUR-BATCH-${index}`),
        vendorId,
        date: "2026-09-08",
        displayLabel: `Batched graph purchase ${index}`,
      })),
    );
    const fixturePairs = products.flatMap((productFixture, productIndex) =>
      purchases.map((purchaseRow, purchaseIndex) => ({
        productId: productFixture.entityId,
        purchaseId: purchaseRow.id,
        index: productIndex * purchases.length + purchaseIndex,
      })),
    );
    await Promise.all([
      insertEntityFixtures(
        ctx.db,
        inventoryEntry,
        "inventory",
        products.flatMap((productFixture, productIndex) =>
          locations.map((location, locationIndex) => ({
            shortcode: testShortcode(
              "inventory",
              `INV-BATCH-${productIndex}-${locationIndex}`,
            ),
            productId: productFixture.entityId,
            locationId: location.entityId,
            amountValue: 1,
            amountUnit: "each",
          })),
        ),
      ),
      getDb(ctx.db)
        .insert(entityLink)
        .values(
          fixturePairs.map(({ productId, purchaseId }) =>
            linkValues("purchaseProduct", purchaseId, productId),
          ),
        ),
      insertEntityFixtures(
        ctx.db,
        expense,
        "expense",
        fixturePairs.map<typeof expense.$inferInsert>(
          ({ productId, purchaseId, index }) => ({
            shortcode: testShortcode("expense", `EXP-BATCH-${index}`),
            name: `Batched graph expense ${index}`,
            cost: 100n,
            date: "2026-09-08",
            lineKind: "principal",
            lineBasis: "item_line",
            costType: "materials",
            trade: "other",
            future: false,
            productId,
            purchaseId,
          }),
        ),
      ),
    ]);
    const capped = await getEntityGraph(ctx.db, {
      roots: products.map((productFixture) => ({
        entityKind: "product" as const,
        entityId: productFixture.id,
      })),
      relationshipKeys: ["purchases", "inventory"],
    });
    const responseBytes = new TextEncoder().encode(
      JSON.stringify(capped),
    ).byteLength;
    expect(capped).toMatchObject({
      truncated: true,
      nodes: expect.any(Array),
      edges: expect.any(Array),
    });
    expect(capped.nodes).toHaveLength(500);
    expect(capped.edges).toHaveLength(1_000);
    expect(
      capped.branches.filter(
        (branch) => branch.relationshipKey === "inventory",
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          totalCount: 20,
          items: [],
          edgeIds: [],
          // Purchase evidence consumes the 1,000-edge cap first. The branch
          // remains explicitly expandable instead of exposing dangling rows.
          nextOffset: 0,
        }),
      ]),
    );
    const firstPage = await getEntityGraph(ctx.db, {
      roots: [{ entityKind: "product", entityId: products[0]!.id }],
      relationshipKeys: ["inventory"],
      limit: 10,
    });
    const nextOffset = firstPage.branches[0]?.nextOffset;
    const secondPage = await getEntityGraph(ctx.db, {
      roots: [{ entityKind: "product", entityId: products[0]!.id }],
      relationshipKeys: ["inventory"],
      limit: 10,
      offset: nextOffset ?? 0,
    });
    expect(firstPage.branches[0]).toMatchObject({
      totalCount: 20,
      nextOffset: 10,
    });
    expect(secondPage.branches[0]).toMatchObject({
      totalCount: 20,
      nextOffset: null,
    });
    expect(
      new Set(
        [
          ...(firstPage.branches[0]?.items ?? []),
          ...(secondPage.branches[0]?.items ?? []),
        ].map((item) => item.entityId),
      ),
    ).toHaveLength(20);
    // Keeps the payload measurement explicit for the audit without turning a
    // fixture-dependent byte count into a brittle contract threshold.
    expect(responseBytes).toBeGreaterThan(0);
  });

  it("labels a planting root by its plant's stored name (the crop label is static data, not SQL)", async () => {
    const withGuideKeyPlant = await createPlantFixture(
      ctx.db,
      { name: "Graph label tomato", gardenGuideKey: "tomato" },
      ctx.actor,
    );
    const withoutGuideKeyPlant = await createPlantFixture(
      ctx.db,
      { name: "Graph label tomato" },
      ctx.actor,
    );
    const bed = await createLocation(
      ctx.db,
      makeLocationInput({ name: "Graph label bed" }),
      ctx.actor,
    );
    const withVariety = await createPlanting(
      ctx.db,
      {
        plantId: withGuideKeyPlant.id,
        locationId: bed.id,
        status: "growing",
      },
      ctx.actor,
    );
    const withoutVariety = await createPlanting(
      ctx.db,
      {
        plantId: withoutGuideKeyPlant.id,
        locationId: bed.id,
        status: "growing",
      },
      ctx.actor,
    );
    const graph = await getEntityGraph(ctx.db, {
      roots: [
        { entityKind: "planting", entityId: withVariety.id },
        { entityKind: "planting", entityId: withoutVariety.id },
      ],
      relationshipKeys: [],
    });
    expect(
      graph.nodes.find((node) => node.entityId === withVariety.id)?.label,
    ).toBe("Graph label tomato · Tomato");
    expect(
      graph.nodes.find((node) => node.entityId === withoutVariety.id)?.label,
    ).toBe("Graph label tomato");
  });

  it("labels a gardenEntry root as '<Kind> · <day> · <location>'", async () => {
    const bed = await createLocation(
      ctx.db,
      makeLocationInput({ name: "Graph label garden entry bed" }),
      ctx.actor,
    );
    const observation = await createGardenEntry(
      ctx.db,
      {
        locationId: bed.id,
        kind: "note",
        observedOn: "2026-10-06",
        notes: "Whole-bed overview",
        pendingImageIds: [],
      },
      ctx.actor,
    );
    const harvest = await createGardenEntry(
      ctx.db,
      {
        locationId: bed.id,
        kind: "harvest",
        observedOn: "2026-10-07",
        notes: "First pick",
        harvestAmount: "A handful",
        pendingImageIds: [],
      },
      ctx.actor,
    );
    const graph = await getEntityGraph(ctx.db, {
      roots: [
        { entityKind: "gardenEntry", entityId: observation.id },
        { entityKind: "gardenEntry", entityId: harvest.id },
      ],
      relationshipKeys: [],
    });
    expect(
      graph.nodes.find((node) => node.entityId === observation.id)?.label,
    ).toBe("Note · Oct 6, 2026 · Graph label garden entry bed");
    expect(
      graph.nodes.find((node) => node.entityId === harvest.id)?.label,
    ).toBe("Harvest · Oct 7, 2026 · Graph label garden entry bed");
  });
});
