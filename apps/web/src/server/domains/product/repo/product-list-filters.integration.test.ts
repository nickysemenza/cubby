import type { ProductCategoryShortcode } from "@cubby/schemas/identifiers";
import type { ProductFilters } from "@cubby/schemas/product";
import { workQueueInput } from "@cubby/schemas/work-queue";
import { eq } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { taxonomyShortcode } from "tooling/product-category-fixtures";
import { TEST_HOME_SHORTCODE, withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { getDb } from "~/server/db/helpers/core";
import { location, product } from "~/server/db/schema";
import { createProductCategory } from "~/server/domains/product-category/repo/product-category";
import { attachProductComponents } from "~/server/domains/product/repo/product-components";
import { projectScaffold } from "~/server/domains/project/repo/lookup";
import { drainStoredDerived } from "~/server/testing/background-queue";
import {
  createInventoryFixture,
  createLocationFixture,
  createProductFixture,
  listProductsFixture,
  makeExpenseInput,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { readWorkQueueFixture as readWorkQueue } from "~/server/testing/work-queue.fixtures";

/**
 * Product filters compile from the declaration (#2410). Failure modes: a
 * related-path filter (stock location, kit links, serving Location) misses
 * soft deletes or descendants, a derived flag inverts or drops NULL rows, a
 * derived presence reads the wrong value, or the category filter stops
 * expanding to sub-categories.
 */
describe("product list declared filters", () => {
  const ctx = withTestDb();

  const world = async () => {
    const garage = await createLocationFixture(
      ctx.db,
      makeLocationInput({
        name: "Parity garage",
        type: "room",
        parentId: TEST_HOME_SHORTCODE,
      }),
      ctx.actor,
    );
    const rack = await createLocationFixture(
      ctx.db,
      makeLocationInput({
        name: "Parity rack",
        type: "shelf",
        parentId: garage.id,
      }),
      ctx.actor,
    );
    const drivers = await createProductCategory(
      ctx.db,
      {
        spendingCategoryId: null,
        spendingCategoryMode: "inherit",
        name: "Parity drivers",
        aliases: [],
        description: null,
        parentId: taxonomyShortcode("tools"),
        sortOrder: 0,
        feature: null,
      },
      ctx.actor,
    );
    const make = (
      name: string,
      extra: { categoryId?: ProductCategoryShortcode; price?: number } = {},
    ) =>
      createProductFixture(
        ctx.db,
        makeProductInput({ name, ...extra }),
        ctx.actor,
      );
    const driver = await make("Parity driver", {
      categoryId: drivers.output.id,
      price: 20,
    });
    const flour = await make("Parity flour", {
      categoryId: taxonomyShortcode("food"),
    });
    const misc = await make("Misc: parity odds");
    const kit = await make("Parity kit");
    const bit = await make("Parity bit");
    const tote = await make("Parity tote");
    await getDb(ctx.db)
      .update(product)
      .set({ expectedQuantity: 1, stockTracked: true })
      .where(eq(product.id, driver.entityId));
    await getDb(ctx.db)
      .update(product)
      .set({ fdc_id: 123456 })
      .where(eq(product.id, flour.entityId));
    await attachProductComponents(
      ctx.db,
      kit.entityId,
      [{ productId: bit.entityId, quantity: 1 }],
      ctx.actor,
    );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Parity kit acquisition",
        productId: kit.id,
        productQuantity: 1,
        cost: 30,
      }),
    );
    for (const where of [rack, garage])
      await createInventoryFixture(
        ctx.db,
        {
          productId: driver.id,
          locationId: where.id,
          amount: { value: 1, unit: "each" },
        },
        ctx.actor,
      );
    await getDb(ctx.db)
      .update(location)
      .set({ productId: tote.entityId })
      .where(eq(location.id, rack.entityId));
    await createRepoEntity(ctx, "task", {
      name: "Parity sift flour",
      subjectProductId: flour.id,
      status: "in_progress",
      trade: "other",
    });
    await createRepoEntity(ctx, "task", {
      name: "Parity bag flour",
      subjectProductId: flour.id,
      status: "done",
      due: { start: "2026-09-01", end: null },
      trade: "other",
    });
    return { garage, rack, drivers, driver, flour, misc, kit, bit, tote };
  };

  // An unavailable stock count cannot establish double-counting, and must
  // remain unavailable when a boolean filter treats it as not applicable.
  it("keeps unavailable stock out of stock-dependent worklists", async () => {
    const w = await world();
    for (const stocked of [w.kit, w.bit])
      await createInventoryFixture(
        ctx.db,
        {
          productId: stocked.id,
          locationId: w.rack.id,
          amount: { value: 1, unit: "each" },
        },
        ctx.actor,
      );
    await createInventoryFixture(
      ctx.db,
      {
        productId: w.flour.id,
        locationId: w.rack.id,
        amount: { value: 200, unit: "g" },
      },
      ctx.actor,
    );
    const all = [w.driver, w.flour, w.misc, w.kit, w.bit, w.tote];
    const list = async (filters: ProductFilters) =>
      (
        await listProductsFixture(
          ctx.db,
          { ...filters, ids: all.map((row) => row.id) },
          [],
          { pageIndex: 0, pageSize: 25 },
        )
      ).data;
    // Stock predicates are live SQL: no background pass before membership.
    expect((await list({ kitAccounting: true })).map((row) => row.id)).toEqual([
      w.kit.id,
    ]);
    // Unlinked ownership exits must not turn every other Product's membership into SQL NULL.
    const disposalVendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic disposal vendor",
    });
    const disposalPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: disposalVendor.output.id,
    });
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic unlinked disposal",
        productId: null,
        purchaseId: disposalPurchase.output.id,
        productQuantity: null,
        cost: -5,
      }),
    );
    expect((await list({ kitAccounting: true })).map((row) => row.id)).toEqual([
      w.kit.id,
    ]);
    // Work sources read the same predicates after their hourly diagnostics.
    await drainStoredDerived(ctx.db);
    const work = await readWorkQueue(ctx.db, {
      input: workQueueInput.parse({ pageSize: 100 }),
      memberPartyId: null,
      memberOnly: false,
    });
    expect(
      work.items
        .filter((row) => row.key.startsWith("kitsCountedTwice:"))
        .map((row) => row.id),
    ).toEqual([w.kit.id]);
    expect(
      (await list({ kitAccounting: false })).map((row) => row.id).sort(),
    ).toEqual(
      all
        .filter((row) => row.id !== w.kit.id)
        .map((row) => row.id)
        .sort(),
    );
    const rows = await list({});
    expect(rows.find((row) => row.id === w.flour.id)?.onHandUnits).toBeNull();
    expect(rows.find((row) => row.id === w.misc.id)?.onHandUnits).toBeNull();
    // A zero-cost negative quantity is a discard; a refund alone does not close ownership.
    for (const disposed of [w.driver, w.flour, w.misc])
      await createRepoEntity(
        ctx,
        "expense",
        makeExpenseInput({
          name: "Synthetic recorded exit",
          productId: disposed.id,
          productQuantity: -1,
          cost: 0,
        }),
      );
    expect(
      (await list({ ownershipReconciliation: true })).map((row) => row.id),
    ).toEqual([w.driver.id]);
    expect(
      (await list({ ownershipReconciliation: false }))
        .map((row) => row.id)
        .sort(),
    ).toEqual(
      all
        .filter((row) => row.id !== w.driver.id)
        .map((row) => row.id)
        .sort(),
    );
  });

  it("filters effective projects without sharing attribution between sibling lines", async () => {
    const fallback = await createRepoEntity(ctx, "project", {
      name: "Synthetic fallback project",
    });
    const explicit = await createRepoEntity(ctx, "project", {
      name: "Synthetic explicit project",
    });
    const vendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic project supplier",
    });
    const purchase = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.output.id,
      defaultProjectId: fallback.output.id,
    });
    const make = async (name: string) =>
      createProductFixture(ctx.db, makeProductInput({ name }), ctx.actor);
    const split = await make("Synthetic multiple project lines");
    const overridden = await make("Synthetic explicit sibling");
    const inherited = await make("Synthetic default sibling");
    const unassigned = await make("Synthetic unattributed line");
    for (const item of [split, overridden])
      await createRepoEntity(
        ctx,
        "expense",
        makeExpenseInput({
          name: "Synthetic explicit attribution",
          productId: item.id,
          purchaseId: purchase.output.id,
          projectId: explicit.output.id,
        }),
      );
    for (const item of [split, inherited])
      await createRepoEntity(
        ctx,
        "expense",
        makeExpenseInput({
          name: "Synthetic inherited attribution",
          productId: item.id,
          purchaseId: purchase.output.id,
        }),
      );
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic no project",
        productId: unassigned.id,
      }),
    );
    const all = [split, overridden, inherited, unassigned];
    const cases: Array<[ProductFilters, typeof all]> = [
      [{ projectPresenceFilter: "has" }, [split, overridden, inherited]],
      [{ projectPresenceFilter: "none" }, [unassigned]],
      [{ projectId: [fallback.output.id] }, [split, inherited]],
      [
        { projectId: [fallback.output.id], projectPresenceFilter: "none" },
        [split, inherited, unassigned],
      ],
      // ID and search may be witnessed by different effective Projects.
      [{ projectId: [fallback.output.id], projectSearch: "explicit" }, [split]],
    ];
    for (const [filters, expected] of cases) {
      const result = await listProductsFixture(
        ctx.db,
        { ...filters, ids: all.map((item) => item.id) },
        [],
        { pageIndex: 0, pageSize: 50 },
      );
      expect(result.count).toBe(expected.length);
      expect(result.data.map((row) => row.id).sort()).toEqual(
        expected.map((item) => item.id).sort(),
      );
    }
    for (const scope of [
      { item: inherited, projects: [fallback] },
      { item: overridden, projects: [explicit] },
      { item: split, projects: [fallback, explicit] },
    ]) {
      const inverse = await projectScaffold.read(ctx.db, {
        filters: { purchasedProductId: [scope.item.id] },
        sorts: [],
        pagination: { pageIndex: 0, pageSize: 50 },
      });
      expect(inverse.count).toBe(scope.projects.length);
      expect(inverse.data.map((row) => row.id).sort()).toEqual(
        scope.projects.map((item) => item.output.id).sort(),
      );
    }
  });
});
