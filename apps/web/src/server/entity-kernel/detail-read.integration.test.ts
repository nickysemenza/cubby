import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { nullableWholeCentToMinor } from "@cubby/schemas/values/money";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { saveMealFoods } from "~/domains/meal/server/repo/food";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { getDb } from "~/server/db/helpers/core";
import {
  entityHiddenImage,
  entityImagePreference,
  expense,
  inventoryEntry,
} from "~/server/db/schema";
import { getEntityFields } from "~/server/entity-kernel/detail-read";
import { executeEntity } from "~/server/entity-kernel/execute";
import {
  resolveEntityAttachments,
  resolveEntityDisplayMedia,
} from "~/server/entity-kernel/repo/entity-display-image";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import {
  clearDataException,
  setDataException,
} from "~/server/generic/data-quality/repo/exceptions";
import { loadDataQualities } from "~/server/generic/data-quality/repo/hydrate";
import { evaluateRow } from "~/server/generic/data-quality/repo/presentation";
import { evaluateLiveQuality } from "~/server/generic/data-quality/repo/stored";
import { drainStoredDerived } from "~/server/testing/background-queue";
import {
  createImageFixture,
  createInventoryFixture,
  createLocationFixture,
  createProductIdentityFixture,
  insertEntityAttachments,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import { buildKernelContext } from "./reference-universe.fixtures";

describe("detail-read query deduplication and data-quality parity", () => {
  const ctx = withTestDb();

  it("deduplicates detail media/attachments and keeps query counts within tight budgets", async () => {
    const db = ctx.db;
    const context = buildKernelContext(db);

    const vendor = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Detail Vendor",
    });
    const location = await createLocationFixture(
      db,
      makeLocationInput({ name: "Synthetic Pantry" }),
      ctx.actor,
    );
    const product = await createProductIdentityFixture(
      db,
      makeProductInput({ name: "Synthetic Widget" }),
      ctx.actor,
    );
    const purchase = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: "2026-05-10",
      statedTotal: nullableWholeCentToMinor(42.5),
    });
    await insertWithShortcode(db, "expense", {
      purchaseId: purchase.id,
      productId: product.entityId,
      name: "Synthetic Widget Line",
      date: "2026-05-10",
      cost: nullableWholeCentToMinor(42.5),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const image = await createImageFixture(db, "detail-test", {
      key: "synthetic/detail-test.jpg",
      filename: "detail-test.jpg",
      contentType: "image/jpeg",
    });
    await insertEntityAttachments(db, [
      {
        entityId: purchase.id,
        imageId: image.id,
        sortOrder: 0,
      },
    ]);

    const meal = await insertWithShortcode(db, "meal", {
      date: "2026-05-10",
      name: "Synthetic Pasta",
      mealKind: "cooked",
    });
    await insertEntityAttachments(db, [
      {
        entityId: meal.id,
        imageId: image.id,
        sortOrder: 0,
      },
    ]);
    const inventory = await createInventoryFixture(
      db,
      {
        productId: product.id,
        locationId: location.id,
        amount: { value: 2, unit: "each" },
      },
      ctx.actor,
    );

    const measure = async <T>(fn: () => Promise<T>) => {
      let queryCount = 0;
      let busyIntervals = 0;
      const value = await withDatabaseOperationMetrics(async (metrics) => {
        const res = await fn();
        queryCount = metrics.queryCount;
        busyIntervals = metrics.queryBusyIntervals;
        return res;
      });
      return { value, queryCount, busyIntervals };
    };

    // Warm up lazy module/hook caches first.
    await executeEntity(context, {
      action: "get",
      entity: "purchase",
      id: purchase.shortcode,
      missing: "error",
    });
    await executeEntity(context, {
      action: "get",
      entity: "meal",
      id: meal.shortcode,
      missing: "error",
    });
    await executeEntity(context, {
      action: "get",
      entity: "inventory",
      id: inventory.id,
      missing: "error",
    });

    // Dirty / unpublished path (before drain):
    const dirtyPurchase = await measure(() =>
      executeEntity(context, {
        action: "get",
        entity: "purchase",
        id: purchase.shortcode,
        missing: "error",
      }),
    );
    const dirtyPurchaseQuality = await measure(() =>
      loadDataQualities(db, "purchase", [purchase.id], "live"),
    );
    const dirtyMeal = await measure(() =>
      executeEntity(context, {
        action: "get",
        entity: "meal",
        id: meal.shortcode,
        missing: "error",
      }),
    );
    const dirtyInventory = await measure(() =>
      executeEntity(context, {
        action: "get",
        entity: "inventory",
        id: inventory.id,
        missing: "error",
      }),
    );

    // Baseline dirty counts (with attachment): purchase=33, purchase quality=13,
    // meal=12 (11 without attachment + 1 embedded Image envelope), inventory=20.
    expect(dirtyPurchase.queryCount).toBeLessThanOrEqual(28);
    expect(dirtyPurchaseQuality.queryCount).toBeLessThanOrEqual(10);
    expect(dirtyMeal.queryCount).toBeLessThanOrEqual(9);
    expect(dirtyInventory.queryCount).toBeLessThanOrEqual(19);

    // Drain derived caches -> clean/published steady state:
    await drainStoredDerived(db);

    const cleanPurchase = await measure(() =>
      executeEntity(context, {
        action: "get",
        entity: "purchase",
        id: purchase.shortcode,
        missing: "error",
      }),
    );
    const cleanPurchaseQuality = await measure(() =>
      loadDataQualities(db, "purchase", [purchase.id], "live"),
    );
    const cleanMeal = await measure(() =>
      executeEntity(context, {
        action: "get",
        entity: "meal",
        id: meal.shortcode,
        missing: "error",
      }),
    );
    const cleanInventory = await measure(() =>
      executeEntity(context, {
        action: "get",
        entity: "inventory",
        id: inventory.id,
        missing: "error",
      }),
    );

    // Baseline clean counts (with attachment): purchase=33 (15 intervals),
    // purchase quality=13, meal=12, inventory=21 (5 intervals).
    expect(cleanPurchase.queryCount).toBeLessThanOrEqual(20);
    expect(cleanPurchaseQuality.queryCount).toBeLessThanOrEqual(2);
    expect(cleanMeal.queryCount).toBeLessThanOrEqual(8);
    expect(cleanInventory.queryCount).toBeLessThanOrEqual(19);
    // Allow 1 interval of CI scheduler jitter on concurrent Promise.all queries (baseline was 5).
    expect(cleanInventory.busyIntervals).toBeLessThanOrEqual(4);

    // Verify 100% parity between dirty (live) and clean (snapshot fast-path) outputs!
    expect(cleanPurchaseQuality.value.get(purchase.id)).toEqual(
      dirtyPurchaseQuality.value.get(purchase.id),
    );
    if (
      cleanPurchase.value.action !== "get" ||
      dirtyPurchase.value.action !== "get" ||
      !cleanPurchase.value.item ||
      !dirtyPurchase.value.item
    ) {
      throw new Error("Expected purchase detail output");
    }
    expect(fieldValueOf(cleanPurchase.value.item.fields.dataQuality)).toEqual(
      cleanPurchaseQuality.value.get(purchase.id),
    );
    expect(fieldValueOf(cleanPurchase.value.item.fields.displayImages)).toEqual(
      fieldValueOf(dirtyPurchase.value.item.fields.displayImages),
    );
    expect(cleanPurchase.value.item.attachments).toEqual(
      dirtyPurchase.value.item.attachments,
    );

    // Verify attachments and display media match standalone resolvers identically.
    const [standaloneMedia, standaloneAttachments] = await Promise.all([
      resolveEntityDisplayMedia(
        db,
        [{ entityKind: "purchase", entityId: purchase.id }],
        { attachments: true },
      ),
      resolveEntityAttachments(db, "purchase", [purchase.id]),
    ]);
    const key = `purchase:${purchase.id}`;
    expect(fieldValueOf(cleanPurchase.value.item.fields.displayImages)).toEqual(
      standaloneMedia.displayImages.get(key) ?? [],
    );
    expect(cleanPurchase.value.item.displayCover).toEqual(
      standaloneMedia.displayCovers.get(key),
    );
    expect(cleanPurchase.value.item.attachments).toHaveLength(
      standaloneAttachments.get(purchase.id)?.length ?? 0,
    );
    const firstAttachment = cleanPurchase.value.item.attachments[0];
    const standaloneFirst = standaloneAttachments.get(purchase.id)?.[0];
    expect(firstAttachment?.id).toBe(standaloneFirst?.id);
    expect(
      firstAttachment ? fieldValueOf(firstAttachment.fields.url) : undefined,
    ).toBe(standaloneFirst?.url);
    expect(firstAttachment?.role).toBe(standaloneFirst?.role);
    expect(firstAttachment?.position).toBe(standaloneFirst?.position);
    expect(
      firstAttachment
        ? fieldValueOf(firstAttachment.fields.representations)
        : undefined,
    ).toEqual(standaloneFirst?.representations);

    // Verify narrowed `getEntityFields` with media fields also reuses preloaded media.
    const narrowMedia = await getEntityFields(
      context,
      "meal",
      { id: meal.shortcode, missing: "error" },
      ["id", "displayImages", "images"],
    );
    expect(narrowMedia?.item).toMatchObject({
      id: meal.shortcode,
      fields: {
        displayImages: {
          result: {
            kind: "live",
            decision: {
              outcome: {
                kind: "value",
                value: expect.arrayContaining([
                  expect.objectContaining({ id: image.shortcode }),
                ]),
              },
            },
          },
        },
        images: {
          result: {
            kind: "live",
            decision: {
              outcome: {
                kind: "value",
                value: expect.arrayContaining([
                  expect.objectContaining({ id: image.shortcode }),
                ]),
              },
            },
          },
        },
      },
    });

    // Verify `inventory` breadcrumb + media + dataQuality parity between clean and dirty.
    if (
      cleanInventory.value.action !== "get" ||
      dirtyInventory.value.action !== "get" ||
      !cleanInventory.value.item ||
      !dirtyInventory.value.item
    ) {
      throw new Error("Expected inventory detail output");
    }
    expect(cleanInventory.value.item.breadcrumb).toEqual(
      dirtyInventory.value.item.breadcrumb,
    );
    expect(fieldValueOf(cleanInventory.value.item.fields.dataQuality)).toEqual(
      (
        await loadDataQualities(db, "inventory", [inventory.entityId], "live")
      ).get(inventory.entityId),
    );
  });

  it("reflects mutations, waivers, and media overrides immediately without waiting for drain", async () => {
    const db = ctx.db;
    const q = getDb(db);
    const context = buildKernelContext(db);

    const vendor = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Freshness Vendor",
    });
    const product = await createProductIdentityFixture(
      db,
      makeProductInput({ name: "Synthetic Fresh Widget" }),
      ctx.actor,
    );
    const purchase = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: "2026-05-10",
      statedTotal: nullableWholeCentToMinor(20),
    });
    const line = await insertWithShortcode(db, "expense", {
      purchaseId: purchase.id,
      productId: product.entityId,
      name: "Synthetic Fresh Line",
      date: "2026-05-10",
      cost: nullableWholeCentToMinor(20),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const image = await createImageFixture(db, "fresh-test", {
      key: "synthetic/fresh-test.jpg",
      filename: "fresh-test.jpg",
      contentType: "image/jpeg",
    });
    await insertEntityAttachments(db, [
      { entityId: purchase.id, imageId: image.id, sortOrder: 0 },
    ]);

    const person = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Diner",
      kind: "member",
    });
    const meal = await insertWithShortcode(db, "meal", {
      date: "2026-05-10",
      name: "Synthetic Salad",
      mealKind: "cooked",
    });
    await insertEntityAttachments(db, [
      { entityId: meal.id, imageId: image.id, sortOrder: 0 },
    ]);

    const location = await createLocationFixture(
      db,
      makeLocationInput({ name: "Synthetic Shelf" }),
      ctx.actor,
    );
    const inventory = await createInventoryFixture(
      db,
      {
        productId: product.id,
        locationId: location.id,
        amount: { value: 1, unit: "each" },
      },
      ctx.actor,
    );

    // Drain everything so all snapshots are clean.
    await drainStoredDerived(db);

    // Confirm clean baseline has purchase_display_image passing (not in gaps).
    const beforePurchase = (
      await loadDataQualities(db, "purchase", [purchase.id], "live")
    ).get(purchase.id);
    expect(beforePurchase).toBeDefined();
    expect(
      beforePurchase!.gaps.some((g) => g.check === "purchase_display_image"),
    ).toBe(false);

    // 1. Media override (EntityImagePreference coverMode = 'none') is NOT in
    // DerivedDirtyTarget, yet must flip purchase_display_image immediately!
    await q.insert(entityImagePreference).values({
      entityKind: "purchase",
      entityId: purchase.id,
      coverMode: "none",
    });
    const afterCoverNone = (
      await loadDataQualities(db, "purchase", [purchase.id], "live")
    ).get(purchase.id);
    expect(
      afterCoverNone!.gaps.some((g) => g.check === "purchase_display_image"),
    ).toBe(true);
    await q
      .delete(entityImagePreference)
      .where(eq(entityImagePreference.entityId, purchase.id));

    // 2. Hiding the only image via EntityHiddenImage on clean Meal must flip
    // meal_display_image immediately!
    await q.insert(entityHiddenImage).values({
      entityKind: "meal",
      entityId: meal.id,
      imageId: image.id,
    });
    const afterHidden = (
      await loadDataQualities(db, "meal", [meal.id], "live")
    ).get(meal.id);
    expect(
      afterHidden!.gaps.some((g) => g.check === "meal_display_image"),
    ).toBe(true);
    await q
      .delete(entityHiddenImage)
      .where(eq(entityHiddenImage.entityId, meal.id));

    // 3. Mutating a related Expense (cost -> null) WITHOUT draining must show
    // up immediately in Purchase's relatedGaps and own unpriced_expense gap!
    await q.update(expense).set({ cost: null }).where(eq(expense.id, line.id));
    const afterExpenseEdit = (
      await loadDataQualities(db, "purchase", [purchase.id], "live")
    ).get(purchase.id);
    expect(
      afterExpenseEdit!.gaps.some((g) => g.check === "unpriced_expense"),
    ).toBe(true);
    expect(
      afterExpenseEdit!.relatedGaps.some((g) => g.check === "expense_cost"),
    ).toBe(true);

    // Restore expense cost and drain again.
    await q
      .update(expense)
      .set({ cost: nullableWholeCentToMinor(20) })
      .where(eq(expense.id, line.id));
    await drainStoredDerived(db);

    // 4. Mutating Meal food entry WITHOUT draining must show missing calories immediately!
    await saveMealFoods(
      db,
      [
        {
          mealId: parseShortcodeFor("meal", meal.shortcode),
          ledgerPartyId: parseShortcodeFor("ledgerParty", person.shortcode),
          sourceKind: "manual",
          name: "Synthetic Dressing",
          isEstimate: false,
          nutrients: { protein: 3 },
        },
      ],
      ctx.actor,
    );
    const mealLiveAfterFood = (
      await loadDataQualities(db, "meal", [meal.id], "live")
    ).get(meal.id);
    expect(
      mealLiveAfterFood?.gaps.some(
        (g) => g.check === "meal_food_calories_missing",
      ),
    ).toBe(true);
    // And the detail envelope marks dataQuality stale until drain refreshes the snapshot.
    const mealAfterFood = await executeEntity(context, {
      action: "get",
      entity: "meal",
      id: meal.shortcode,
      missing: "error",
    });
    if (mealAfterFood.action !== "get" || !mealAfterFood.item)
      throw new Error("Expected meal detail");
    expect(mealAfterFood.item.fields.dataQuality.result).toMatchObject({
      kind: "cached",
      freshness: "stale",
    });

    // 5. Mutating Inventory verifiedAt WITHOUT draining must close inventory_verified immediately!
    const invBefore = (
      await loadDataQualities(db, "inventory", [inventory.entityId], "live")
    ).get(inventory.entityId);
    expect(invBefore!.gaps.some((g) => g.check === "inventory_verified")).toBe(
      true,
    );
    await q
      .update(inventoryEntry)
      .set({ verifiedAt: new Date("2026-05-11T00:00:00Z") })
      .where(eq(inventoryEntry.id, inventory.entityId));
    const invAfter = (
      await loadDataQualities(db, "inventory", [inventory.entityId], "live")
    ).get(inventory.entityId);
    expect(invAfter!.gaps.some((g) => g.check === "inventory_verified")).toBe(
      false,
    );

    // 6. Waiver added -> drained -> cleared must immediately restore the gap!
    await setDataException(
      db,
      {
        entityId: purchase.shortcode,
        check: "settlement_reference",
        reason: "not_applicable",
        note: "Synthetic gift credit",
      },
      ctx.actor,
    );
    await drainStoredDerived(db);

    const waivedClean = (
      await loadDataQualities(db, "purchase", [purchase.id], "live")
    ).get(purchase.id);
    expect(
      waivedClean!.gaps.some((g) => g.check === "settlement_reference"),
    ).toBe(false);
    expect(
      waivedClean!.exceptions.some(
        (e) => e.check === "settlement_reference" && e.state === "active",
      ),
    ).toBe(true);

    await clearDataException(
      db,
      {
        entityId: purchase.shortcode,
        check: "settlement_reference",
      },
      ctx.actor,
    );
    const unwaivedImmediate = (
      await loadDataQualities(db, "purchase", [purchase.id], "live")
    ).get(purchase.id);
    expect(
      unwaivedImmediate!.gaps.some((g) => g.check === "settlement_reference"),
    ).toBe(true);

    // 7. Verify standalone `loadDataQualities` matches raw `evaluateLiveQuality`
    // identically across meal, inventory, and product after drain!
    await drainStoredDerived(db);
    for (const [kind, id] of [
      ["meal", meal.id],
      ["inventory", inventory.entityId],
      ["product", product.entityId],
    ] as const) {
      const fast = (await loadDataQualities(db, kind, [id], "live")).get(id);
      const [directLive] = await evaluateLiveQuality(db, storedEntryFor(kind), [
        id,
      ]);
      expect(fast).toEqual({
        ...evaluateRow(kind, directLive!),
        relatedGaps: [],
        relatedExceptions: [],
      });
    }
  });
});
