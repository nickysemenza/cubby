import { randomUUID } from "node:crypto";

import { parseShortcodeFor, type ProductId } from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  compactEntityKindCounts,
  getEntityCounts,
} from "~/domains/dashboard/server/repo/dashboard";
import {
  backfillPendingHealthDays,
  getHealthWeights,
  readDailyHealthQuantity,
} from "~/domains/health/server/repo/archive";
import { refreshIngredientReadSnapshots } from "~/domains/ingredient/server/repo/read-snapshot";
import { ingredientScaffold } from "~/domains/ingredient/server/repo/search";
import { productScaffold } from "~/domains/product/server/repo/crud";
import {
  productListFactsOrLiveSql,
  refreshProductListFacts,
} from "~/domains/product/server/repo/list-facts";
import { listEmailDecisions } from "~/domains/purchase-import/server/repo/email-decisions";
import { updateShipmentRowWithIdentity } from "~/domains/shipment/server/repo/shipment-identity-writer";
import { refreshShipmentSellers } from "~/domains/shipment/server/repo/shipment-vendor";
import { refreshVendorReadSnapshots } from "~/domains/vendor/server/repo/read-snapshot";
import { vendorScaffold } from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { storedDerived } from "~/server/db/derived-declarations";
import {
  DERIVED_BROAD_ENTITY_ID,
  derivedDirtyTarget,
} from "~/server/db/derived-write-schema";
import { getDb } from "~/server/db/helpers/core";
import {
  decision,
  emailClassificationObservation,
  entityExternalId,
  entityLink,
  expense,
  externalSource,
  healthDay,
  healthOrigin,
  healthReading,
  healthStream,
  inventoryEntry,
  product,
  recipeSection,
  recipeSectionIngredient,
  runOperation,
  searchDocument,
} from "~/server/db/schema";
import { resolveInputTargets } from "~/server/generic/derived/repo/write-targets";
import { searchTagsLateralSql } from "~/server/generic/search/repo/search-tags";
import { findGroupedSearchHits } from "~/server/generic/search/service/search-grouping.service";
import { findLexicalSearchCandidates } from "~/server/generic/search/service/search.service";

describe("PR 3 non-money projections parity", () => {
  const ctx = withTestDb();

  it("keeps IngredientReadSnapshot, VendorReadSnapshot, ProductReadSnapshot listFacts, EntityKindCount, and Shipment seller in exact parity with live reads", async () => {
    const db = ctx.db;
    const q = getDb(db);

    const brand = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Roaster",
    });
    const seller = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Grocer",
    });
    const category = await insertWithShortcode(db, "productCategory", {
      name: "Synthetic Pantry",
    });
    const ing = await insertWithShortcode(db, "ingredient", {
      name: "Synthetic Whole Beans",
    });
    const prod = await insertWithShortcode(db, "product", {
      name: "Synthetic Roast 12oz",
      brandId: brand.id,
      categoryId: category.id,
      ingredientId: ing.id,
      expectedQuantity: 2,
    });
    const componentProd = await insertWithShortcode(db, "product", {
      name: "Synthetic Filter Pack",
    });
    const loc = await insertWithShortcode(db, "location", {
      name: "Synthetic Shelf",
      type: "shelf",
    });
    await insertWithShortcode(db, "inventory", {
      productId: prod.id,
      locationId: loc.id,
      amountValue: 2,
      amountUnit: "each",
    });
    await q
      .insert(externalSource)
      .values({ slug: "gtin", label: "GTIN" })
      .onConflictDoNothing();
    await q.insert(entityExternalId).values({
      entityId: prod.id,
      entityKind: "product",
      source: "gtin",
      kind: "gtin_14",
      externalId: "00012345678905",
      isPrimary: true,
    });
    await q.insert(entityLink).values({
      kind: "productComponent",
      fromEntityId: prod.id,
      fromKind: "product",
      toEntityId: componentProd.id,
      toKind: "product",
      quantity: 1,
    });

    const pur = await insertWithShortcode(db, "purchase", {
      vendorId: seller.id,
      date: "2026-07-10",
    });
    await insertWithShortcode(db, "expense", {
      name: "Synthetic Roast Line",
      purchaseId: pur.id,
      productId: prod.id,
      cost: moneyToMinor(18.5),
      lineKind: "principal",
      costType: "materials",
      productQuantity: 2,
      date: "2026-07-10",
    });

    const rec = await insertWithShortcode(db, "recipe", {
      name: "Synthetic Pour Over",
      servings: 1,
    });
    const [sec] = await q
      .insert(recipeSection)
      .values({ recipeId: rec.id, name: "Main", sortOrder: 0 })
      .returning();
    await q.insert(recipeSectionIngredient).values({
      recipeSectionId: sec!.id,
      ingredientId: ing.id,
      sortOrder: 0,
      amounts: [{ value: 20, unit: "g" }],
    });

    const ship = await insertWithShortcode(db, "shipment", {
      name: "Synthetic Parcel",
      purchaseId: pur.id,
      purpose: "incoming",
    });
    await q.execute(sql`
      WITH cap AS (
        INSERT INTO "ShipmentSourceCapture" ("sourceKey", source, checksum, "actorUserId")
        VALUES (
          'syn-parity-cap',
          '{"kind":"tracking_page","url":"https://example.com/track","capturedAt":"2026-07-11T12:00:00Z"}'::jsonb,
          'syn-parity-chk',
          ${ctx.actor.userId}
        )
        RETURNING id
      ),
      pkg AS (
        INSERT INTO "ShipmentSourcePackage" ("sourceKey", "packageKey", "shipmentId")
        VALUES ('syn-parity-cap', 'pkg-1', ${ship.id})
        RETURNING id
      ),
      obs AS (
        INSERT INTO "ShipmentObservation" (
          "shipmentId", "sourceCaptureId", "sourceKey", "sourcePackageId", "occurrenceKey", fingerprint, event, "firstSeenAt", "lastSeenAt"
        )
        SELECT
          ${ship.id},
          cap.id,
          'syn-parity-cap',
          pkg.id,
          'syn-occ-1',
          'syn-fp-1',
          '{"status":"in_transit","time":{"kind":"date","value":"2026-07-11"},"timeBasis":"carrier_event"}'::jsonb,
          now(),
          now()
        FROM cap, pkg
        RETURNING id
      )
      SELECT id FROM obs
    `);
    await updateShipmentRowWithIdentity(db, ship.id, {
      trackingNumber: "1Z999AA10123456784",
    });

    // Live SQL reads (snapshots not materialized yet).
    const ingLive = await ingredientScaffold.get(
      db,
      [parseShortcodeFor("ingredient", ing.shortcode)],
      ["appearsInRecipes", "ownRecipeCount"],
    );
    const vendorLive = await vendorScaffold.get(
      db,
      [
        parseShortcodeFor("vendor", brand.shortcode),
        parseShortcodeFor("vendor", seller.shortcode),
      ],
      [
        "brandSpend",
        "brandCategoryCount",
        "purchasedBrandProductCount",
        "documentedPurchaseCount",
        "missingItemizationCount",
        "latestPurchaseDate",
      ],
    );
    const prodLive = await productScaffold.get(
      db,
      [parseShortcodeFor("product", prod.shortcode)],
      ["expenseCount", "componentCount"],
    );

    // Materialize snapshots and clear DerivedDirtyTarget so reads hit snapshot fast paths.
    await refreshIngredientReadSnapshots(db, [ing.id]);
    await refreshVendorReadSnapshots(db, [brand.id, seller.id]);
    await refreshProductListFacts(db, [prod.id, componentProd.id]);
    await refreshShipmentSellers(db, [ship.id]);
    await q.execute(sql`DELETE FROM "DerivedDirtyTarget"`);

    const ingSnap = await ingredientScaffold.get(
      db,
      [parseShortcodeFor("ingredient", ing.shortcode)],
      ["appearsInRecipes", "ownRecipeCount"],
    );
    const vendorSnap = await vendorScaffold.get(
      db,
      [
        parseShortcodeFor("vendor", brand.shortcode),
        parseShortcodeFor("vendor", seller.shortcode),
      ],
      [
        "brandSpend",
        "brandCategoryCount",
        "purchasedBrandProductCount",
        "documentedPurchaseCount",
        "missingItemizationCount",
        "latestPurchaseDate",
      ],
    );
    const prodSnap = await productScaffold.get(
      db,
      [parseShortcodeFor("product", prod.shortcode)],
      ["expenseCount", "componentCount"],
    );

    expect(ingSnap.data).toEqual(ingLive.data);
    expect(vendorSnap.data).toEqual(vendorLive.data);
    expect(prodSnap.data).toEqual(prodLive.data);

    // Broad/sweep dirty markers must serve stored snapshots cleanly without falling back to full-table live queries.
    await q.insert(derivedDirtyTarget).values([
      {
        compute: "sweep:ingredient.readSnapshot",
        entityId: DERIVED_BROAD_ENTITY_ID,
        op: "sweep",
      },
      {
        compute: "sweep:vendor.readSnapshot",
        entityId: DERIVED_BROAD_ENTITY_ID,
        op: "sweep",
      },
      {
        compute: "sweep:product.listFacts",
        entityId: DERIVED_BROAD_ENTITY_ID,
        op: "sweep",
      },
      {
        compute: "table:ProductCategory",
        entityId: category.id,
        op: "update",
      },
      {
        compute: "table:Expense",
        entityId: DERIVED_BROAD_ENTITY_ID,
        op: "delete",
      },
    ]);
    await q.execute(
      sql`UPDATE "IngredientReadSnapshot" SET "ownRecipeCount" = 77 WHERE "ingredientId" = ${ing.id}`,
    );
    await q.execute(
      sql`UPDATE "VendorReadSnapshot" SET "documentedPurchaseCount" = 88 WHERE "vendorId" = ${seller.id}`,
    );
    await q.execute(
      sql`UPDATE "ProductReadSnapshot" SET "expenseCount" = 99 WHERE "entityId" = ${prod.id}`,
    );

    const ingBroad = await ingredientScaffold.get(
      db,
      [parseShortcodeFor("ingredient", ing.shortcode)],
      ["ownRecipeCount"],
    );
    const vendorBroad = await vendorScaffold.get(
      db,
      [parseShortcodeFor("vendor", seller.shortcode)],
      ["documentedPurchaseCount"],
    );
    const prodBroad = await productScaffold.get(
      db,
      [parseShortcodeFor("product", prod.shortcode)],
      ["expenseCount"],
    );
    expect(ingBroad.data[0]?.ownRecipeCount).toBe(77);
    expect(vendorBroad.data[0]?.documentedPurchaseCount).toBe(88);
    expect(prodBroad.data[0]?.expenseCount).toBe(99);

    // Restoring clean snapshots brings them back in parity.
    await refreshIngredientReadSnapshots(db, [ing.id]);
    await refreshVendorReadSnapshots(db, [brand.id, seller.id]);
    await refreshProductListFacts(db, [prod.id, componentProd.id]);
    await q.execute(sql`DELETE FROM "DerivedDirtyTarget"`);

    // Verify Shipment resolvedSellerVendorId + app-owned ShipmentTrackingKey sync.
    const shipRes = await q.execute<{ resolvedSellerVendorId: string | null }>(
      sql`SELECT "resolvedSellerVendorId" FROM "Shipment" WHERE id = ${ship.id}`,
    );
    expect(shipRes.rows[0]?.resolvedSellerVendorId).toBe(seller.id);

    const keyRows = await q.execute<{ trackingKey: string }>(
      sql`SELECT "trackingKey" FROM "ShipmentTrackingKey" WHERE "shipmentId" = ${ship.id}`,
    );
    expect(keyRows.rows).toHaveLength(1);

    // Verify EntityKindCount (+ EntityKindCountDelta compaction) matches dashboard and list counts.
    const countsBeforeCompact = await getEntityCounts(db);
    expect(countsBeforeCompact.product).toBe(2);
    expect(countsBeforeCompact.vendor).toBeGreaterThanOrEqual(2);
    expect(countsBeforeCompact.ingredient).toBe(1);
    expect(countsBeforeCompact.purchase).toBe(1);

    const compacted = await compactEntityKindCounts(db);
    expect(compacted).toBeGreaterThan(0);
    const countsAfterCompact = await getEntityCounts(db);
    expect(countsAfterCompact).toEqual(countsBeforeCompact);

    const listPage = await productScaffold.read(db, {
      filters: {},
      sorts: [],
      pagination: { pageIndex: 0, pageSize: 10 },
      includeCount: true,
    });
    expect(listPage.count).toBe(2);
    const countOnly = await productScaffold.read(db, {
      filters: {},
      sorts: [],
      pagination: { pageIndex: 0, pageSize: 0 },
      readIntent: "count",
    });
    expect(countOnly.count).toBe(2);
  });

  it("invalidates previous Product, Brand, and Ingredient snapshots immediately on narrow reassignments and deletes while staying bounded under bulk queues", async () => {
    const db = ctx.db;
    const q = getDb(db);

    const brandA = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Brand Alpha",
    });
    const brandB = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Brand Beta",
    });
    const seller = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Market",
    });
    const category = await insertWithShortcode(db, "productCategory", {
      name: "Synthetic Goods",
    });
    const ingA = await insertWithShortcode(db, "ingredient", {
      name: "Synthetic Flour Alpha",
    });
    const ingB = await insertWithShortcode(db, "ingredient", {
      name: "Synthetic Flour Beta",
    });
    const prodA = await insertWithShortcode(db, "product", {
      name: "Synthetic Bag Alpha",
      brandId: brandA.id,
      categoryId: category.id,
      ingredientId: ingA.id,
    });
    const prodB = await insertWithShortcode(db, "product", {
      name: "Synthetic Bag Beta",
      brandId: brandB.id,
      categoryId: category.id,
      ingredientId: ingB.id,
    });
    const loc = await insertWithShortcode(db, "location", {
      name: "Synthetic Pantry Shelf",
      type: "shelf",
    });
    const inv = await insertWithShortcode(db, "inventory", {
      productId: prodA.id,
      locationId: loc.id,
      amountValue: 1,
      amountUnit: "each",
    });
    const pur = await insertWithShortcode(db, "purchase", {
      vendorId: seller.id,
      date: "2026-07-15",
    });
    const exp = await insertWithShortcode(db, "expense", {
      name: "Synthetic Bag Line",
      purchaseId: pur.id,
      productId: prodA.id,
      cost: moneyToMinor(24),
      lineKind: "principal",
      costType: "materials",
      date: "2026-07-15",
    });
    const rec = await insertWithShortcode(db, "recipe", {
      name: "Synthetic Loaf",
      servings: 4,
    });
    const [sec] = await q
      .insert(recipeSection)
      .values({ recipeId: rec.id, name: "Dough", sortOrder: 0 })
      .returning();
    const [rsi] = await q
      .insert(recipeSectionIngredient)
      .values({
        recipeSectionId: sec!.id,
        ingredientId: ingA.id,
        sortOrder: 0,
        amounts: [{ value: 500, unit: "g" }],
      })
      .returning();

    const materializeAll = async () => {
      await refreshProductListFacts(db, [prodA.id, prodB.id]);
      await refreshVendorReadSnapshots(db, [brandA.id, brandB.id, seller.id]);
      await refreshIngredientReadSnapshots(db, [ingA.id, ingB.id]);
      await q.delete(derivedDirtyTarget);
    };

    const getProductCounts = async (shortcode: string) =>
      (
        await productScaffold.get(
          db,
          [parseShortcodeFor("product", shortcode)],
          ["expenseCount", "componentCount"],
        )
      ).data[0];

    const getProductLocation = async (productId: ProductId) => {
      const [row] = await q
        .select({
          location: productListFactsOrLiveSql(
            sql`${product.id}`,
            sql`prs."locationName"`,
            sql`(SELECT min(l.name) FROM "InventoryEntry" ie JOIN "Location" l ON l.id = ie."locationId" AND l."deletedAt" IS NULL WHERE ie."productId" = ${product.id} AND ie."deletedAt" IS NULL)`,
          ),
        })
        .from(product)
        .where(eq(product.id, productId));
      return row?.location ?? null;
    };

    const getVendorBrandFacts = async (shortcode: string) =>
      (
        await vendorScaffold.get(
          db,
          [parseShortcodeFor("vendor", shortcode)],
          ["brandSpend", "brandCategoryCount", "purchasedBrandProductCount"],
        )
      ).data[0];

    const getIngredientFacts = async (shortcode: string) => {
      const [row] = (
        await ingredientScaffold.get(
          db,
          [parseShortcodeFor("ingredient", shortcode)],
          ["ownRecipeCount"],
        )
      ).data;
      const withProduct = await ingredientScaffold.read(db, {
        filters: { ids: [shortcode], productPresenceFilter: "has" },
        sorts: [],
        pagination: { pageIndex: 0, pageSize: 5 },
      });
      return {
        ownRecipeCount: row?.ownRecipeCount,
        hasProduct: withProduct.data.some((item) => item.id === shortcode),
      };
    };

    await materializeAll();

    // 1. Move Expense from prodA (brandA) -> prodB (brandB): old product AND old brand update immediately.
    await q
      .update(expense)
      .set({ productId: prodB.id })
      .where(eq(expense.id, exp.id));

    expect((await getProductCounts(prodA.shortcode))?.expenseCount).toBe(0);
    expect((await getProductCounts(prodB.shortcode))?.expenseCount).toBe(1);
    expect(await getVendorBrandFacts(brandA.shortcode)).toMatchObject({
      brandSpend: 0,
      purchasedBrandProductCount: 0,
    });
    expect(await getVendorBrandFacts(brandB.shortcode)).toMatchObject({
      brandSpend: 24,
      purchasedBrandProductCount: 1,
    });

    // 2. Hard-delete InventoryEntry from prodA: old product location clears immediately.
    await materializeAll();
    expect(await getProductLocation(prodA.id)).toBe("Synthetic Pantry Shelf");
    await q.delete(inventoryEntry).where(eq(inventoryEntry.id, inv.id));
    expect(await getProductLocation(prodA.id)).toBeNull();

    // 3. Move prodA from brandA/ingA -> brandB/ingB: old brand category count AND old ingredient hasProduct update immediately.
    await materializeAll();
    await q
      .update(product)
      .set({ brandId: brandB.id, ingredientId: ingB.id })
      .where(eq(product.id, prodA.id));

    expect(
      (await getVendorBrandFacts(brandA.shortcode))?.brandCategoryCount,
    ).toBe(0);
    expect(await getIngredientFacts(ingA.shortcode)).toMatchObject({
      hasProduct: false,
      ownRecipeCount: 1,
    });

    // 4. Hard-delete RecipeSectionIngredient from ingA: old ingredient recipe count drops immediately.
    await materializeAll();
    await q
      .delete(recipeSectionIngredient)
      .where(eq(recipeSectionIngredient.id, rsi!.id));
    expect((await getIngredientFacts(ingA.shortcode))?.ownRecipeCount).toBe(0);

    // 5. Bulk child queue (>250 rows in table:Expense and table:Product) serves stored snapshots
    // without triggering global live recomputation.
    await materializeAll();
    await q.execute(
      sql`UPDATE "ProductReadSnapshot" SET "expenseCount" = 71 WHERE "entityId" = ${prodA.id}`,
    );
    await q.execute(
      sql`UPDATE "VendorReadSnapshot" SET "brandCategoryCount" = 72 WHERE "vendorId" = ${brandA.id}`,
    );
    await q.execute(
      sql`UPDATE "IngredientReadSnapshot" SET "ownRecipeCount" = 73 WHERE "ingredientId" = ${ingA.id}`,
    );

    const bulkDirty = [
      ...Array.from({ length: 260 }, () => ({
        compute: "table:Expense",
        entityId: randomUUID(),
        op: "update" as const,
        columns: ["productId"],
        previous: { productId: [prodA.id] },
      })),
      ...Array.from({ length: 260 }, () => ({
        compute: "table:Product",
        entityId: randomUUID(),
        op: "update" as const,
        columns: ["brandId", "ingredientId"],
        previous: { brandId: [brandA.id], ingredientId: [ingA.id] },
      })),
    ];
    await q.insert(derivedDirtyTarget).values(bulkDirty);

    expect((await getProductCounts(prodA.shortcode))?.expenseCount).toBe(71);
    expect(
      (await getVendorBrandFacts(brandA.shortcode))?.brandCategoryCount,
    ).toBe(72);
    expect((await getIngredientFacts(ingA.shortcode))?.ownRecipeCount).toBe(73);
  });

  it("maintains HealthDay parity across range-scoped fallback and chunked background backfill", async () => {
    const db = ctx.db;
    const q = getDb(db);
    const member = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Athlete",
      kind: "member",
    });

    // Seed a legacy bodyMass stream (`daysRolledUp = false`) with existing readings.
    const [massStream] = await q
      .insert(healthStream)
      .values({
        memberId: member.id,
        type: "HKQuantityTypeIdentifierBodyMass",
        daysRolledUp: false,
      })
      .returning();
    const [massOrigin] = await q
      .insert(healthOrigin)
      .values({
        streamId: massStream!.id,
        hash: "syn-mass-origin",
        source: "Synthetic Scale",
        unit: "kg",
        envelope: "{}",
      })
      .returning();
    await q.insert(healthReading).values([
      {
        streamId: massStream!.id,
        uuid: "77777777-7777-4777-8777-777777777701",
        originId: massOrigin!.id,
        start: new Date("2026-07-01T15:00:00.000Z"),
        end: new Date("2026-07-01T15:00:00.000Z"),
        value: 77.1,
      },
      {
        streamId: massStream!.id,
        uuid: "77777777-7777-4777-8777-777777777702",
        originId: massOrigin!.id,
        start: new Date("2026-07-02T15:00:00.000Z"),
        end: new Date("2026-07-02T15:00:00.000Z"),
        value: 76.8,
      },
    ]);

    // Also seed a legacy cumulative stepCount stream (`daysRolledUp = false`).
    const [stepStream] = await q
      .insert(healthStream)
      .values({
        memberId: member.id,
        type: "HKQuantityTypeIdentifierStepCount",
        daysRolledUp: false,
      })
      .returning();
    const [stepOrigin] = await q
      .insert(healthOrigin)
      .values({
        streamId: stepStream!.id,
        hash: "syn-step-origin",
        source: "Synthetic Watch",
        unit: "count",
        envelope: "{}",
      })
      .returning();
    await q.insert(healthReading).values([
      {
        streamId: stepStream!.id,
        uuid: "77777777-7777-4777-8777-777777777711",
        originId: stepOrigin!.id,
        start: new Date("2026-07-02T16:00:00.000Z"),
        end: new Date("2026-07-02T16:30:00.000Z"),
        value: 2500,
      },
      {
        streamId: stepStream!.id,
        uuid: "77777777-7777-4777-8777-777777777712",
        originId: stepOrigin!.id,
        start: new Date("2026-07-02T18:00:00.000Z"),
        end: new Date("2026-07-02T18:30:00.000Z"),
        value: 3500,
      },
    ]);

    // Before background backfill, reads use range-scoped HealthReading fallback and write zero HealthDay rows.
    const fallbackWeights = await getHealthWeights(
      db,
      member.id,
      "2026-07-01",
      "2026-07-03",
    );
    expect(fallbackWeights.size).toBe(2);
    expect(fallbackWeights.get("2026-07-01")).toBeCloseTo(77.1, 3);
    expect(fallbackWeights.get("2026-07-02")).toBeCloseTo(76.8, 3);

    const fallbackSteps = await readDailyHealthQuantity(
      db,
      member.id,
      "HKQuantityTypeIdentifierStepCount",
      "2026-07-01",
      "2026-07-03",
    );
    expect(fallbackSteps.byDay.get("2026-07-02")).toBe(6000);
    expect((await q.select().from(healthDay)).length).toBe(0);

    // Run background backfill until all legacy streams are rolled up into HealthDay.
    const firstPass = await backfillPendingHealthDays(db);
    expect(firstPass).toEqual({ processedStreams: 1, more: true });
    const secondPass = await backfillPendingHealthDays(db);
    expect(secondPass).toEqual({ processedStreams: 1, more: false });
    expect((await q.select().from(healthDay)).length).toBe(3);

    // After backfill, reads serve directly from HealthDay with exact parity.
    const rolledWeights = await getHealthWeights(
      db,
      member.id,
      "2026-07-01",
      "2026-07-03",
    );
    expect([...rolledWeights.entries()]).toEqual([
      ...fallbackWeights.entries(),
    ]);

    const rolledSteps = await readDailyHealthQuantity(
      db,
      member.id,
      "HKQuantityTypeIdentifierStepCount",
      "2026-07-01",
      "2026-07-03",
    );
    expect([...rolledSteps.byDay.entries()]).toEqual([
      ...fallbackSteps.byDay.entries(),
    ]);
  });

  it("pages and filters email decisions accurately via materialized member_reviews and late hydration", async () => {
    const db = ctx.db;
    const q = getDb(db);
    const member = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Reviewer",
      kind: "member",
    });
    const mail = await insertWithShortcode(db, "email", {
      ledgerPartyId: member.id,
      mailboxId: "synthetic-inbox",
      messageId: "synthetic-msg-decisions",
      checksum: "chk-dec-1",
      status: "completed",
    });
    const synRun = await insertWithShortcode(db, "run", {
      purpose: "mail_import",
      coordinatorModel: coordinatorModelFor("mail_import"),
      status: "completed",
      actorName: "Synthetic Runner",
      actorUserId: ctx.actor.userId,
      actorEmail: "synthetic@example.com",
      ledgerPartyId: member.id,
      actorLedgerPartyShortcode: member.shortcode,
      trigger: "manual",
    });

    const [obs1] = await q
      .insert(emailClassificationObservation)
      .values({
        emailId: mail.id,
        checksum: "chk-dec-1",
        operation: "mailbox-triage",
        classification: "related",
        stage: "rule",
        application: "applied",
        createdAt: new Date("2026-07-10T10:00:00.000Z"),
      })
      .returning();
    const [obs2] = await q
      .insert(emailClassificationObservation)
      .values({
        emailId: mail.id,
        checksum: "chk-dec-1",
        operation: "mailbox-triage",
        classification: "unrelated",
        stage: "rule",
        application: "applied",
        createdAt: new Date("2026-07-10T11:00:00.000Z"),
      })
      .returning();

    // Mark obs1 as wrong via a member review Decision.
    await q.insert(decision).values({
      channel: "assignment",
      subject: `email:${mail.id}`,
      slot: `review:${obs1!.id}:grade`,
      field: `review:${obs1!.id}:grade`,
      kind: "set",
      actorKind: "member",
      actorId: "synthetic-user",
      value: {
        family: "email_relevance",
        subjectId: obs1!.id,
        emailId: mail.id,
        operationId: "grade",
        verdict: "wrong",
        authority: "member",
        correction: {},
        intent: "grade",
        subject: {},
      },
      at: new Date("2026-07-10T12:00:00.000Z"),
    });

    const outcomeId = "99999999-9999-4999-8999-999999999999";
    await q.insert(runOperation).values({
      runId: synRun.id,
      kind: "target_outcome",
      state: "completed",
      operationId: "synthetic-outcome-key",
      inputFingerprint: "syn-input-fp-1",
      result: {
        target: {
          entityKind: "email",
          entityId: mail.id,
        },
        mailOutcome: {
          id: outcomeId,
          createdAt: "2026-07-10T11:30:00.000Z",
          fingerprint: "fp-1",
          checksum: "chk-dec-1",
          judgment: { status: "skipped", reason: "synthetic" },
        },
      },
    });

    const all = await listEmailDecisions(db, {
      reviewStatus: "all",
      limit: 10,
      offset: 0,
    });
    expect(all.totalCount).toBe(3);
    expect(all.items.map((item) => item.id)).toEqual([
      outcomeId,
      obs2!.id,
      obs1!.id,
    ]);
    expect(all.items[0]?.records).toEqual([
      { entity: "email", id: mail.shortcode },
    ]);

    const wrongOnly = await listEmailDecisions(db, {
      reviewStatus: "wrong",
      limit: 10,
      offset: 0,
    });
    expect(wrongOnly.totalCount).toBe(1);
    expect(wrongOnly.items[0]?.id).toBe(obs1!.id);

    const unreviewedOnly = await listEmailDecisions(db, {
      reviewStatus: "unreviewed",
      limit: 10,
      offset: 0,
    });
    expect(unreviewedOnly.totalCount).toBe(2);

    const reviewedOnly = await listEmailDecisions(db, {
      reviewStatus: "reviewed",
      limit: 10,
      offset: 0,
    });
    expect(reviewedOnly.totalCount).toBe(1);
    expect(reviewedOnly.items[0]?.id).toBe(obs1!.id);
  });

  it("scopes shipment.seller Email.orderKeys fan-out to matching Shipment.orderId only", async () => {
    const db = ctx.db;
    const party = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Member",
      kind: "member",
    });
    const matchedShip = await insertWithShortcode(db, "shipment", {
      name: "Synthetic Matched Shipment",
      purpose: "incoming",
      orderId: "111-2222222-3333333",
    });
    const unrelatedShip = await insertWithShortcode(db, "shipment", {
      name: "Synthetic Unrelated Shipment",
      purpose: "incoming",
      orderId: "999-8888888-7777777",
    });
    const mailWithOrder = await insertWithShortcode(db, "email", {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-mailbox",
      messageId: "syn-ord-msg-1",
      sender: "orders@synthetic-shop.test",
      subject: "Synthetic order receipt",
      receivedAt: new Date("2026-07-10T10:00:00Z"),
      checksum: "syn-ord-chk-1",
      status: "completed",
      orderKeys: ["111-2222222-3333333"],
    });
    const mailEmpty = await insertWithShortcode(db, "email", {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-mailbox",
      messageId: "syn-ord-msg-2",
      sender: "newsletter@synthetic-shop.test",
      subject: "Synthetic newsletter",
      receivedAt: new Date("2026-07-10T11:00:00Z"),
      checksum: "syn-ord-chk-2",
      status: "completed",
      orderKeys: [],
    });

    const sellerDecl = storedDerived("shipment", "seller")!;
    const orderKeyInput = sellerDecl.inputs.find(
      (input) => input.table === "Email" && "orderKeys" in input.match,
    )!;

    expect(
      await resolveInputTargets(
        db,
        sellerDecl,
        orderKeyInput,
        { table: "Email", ids: [mailEmpty.id], columns: ["orderKeys"] },
        50,
      ),
    ).toEqual([]);

    expect(
      await resolveInputTargets(
        db,
        sellerDecl,
        orderKeyInput,
        { table: "Email", ids: [mailWithOrder.id], columns: ["orderKeys"] },
        50,
      ),
    ).toEqual([matchedShip.id]);

    expect(
      await resolveInputTargets(
        db,
        sellerDecl,
        orderKeyInput,
        {
          table: "Email",
          ids: [mailEmpty.id],
          columns: ["orderKeys"],
          previous: { "orderKeys[*]": ["999-8888888-7777777"] },
        },
        50,
      ),
    ).toEqual([unrelatedShip.id]);
  });

  it("ranks name, notes and typo hits", async () => {
    const db = ctx.db;
    const q = getDb(db);
    const p1 = await insertWithShortcode(db, "product", {
      name: "Synthetic Espresso Blend",
    });
    const p2 = await insertWithShortcode(db, "product", {
      name: "Daily Drip Pack",
    });

    await q.insert(searchDocument).values([
      {
        entityId: p1.id,
        entityKind: "product",
        title: "Synthetic Espresso Blend",
        subtitle: null,
        body: "Dark roast espresso beans",
        normalizedText: "synthetic espresso blend dark roast espresso beans",
        searchVector: sql`to_tsvector('english', 'Synthetic Espresso Blend Dark roast espresso beans')`,
        aliases: ["espresso"],
        keywords: ["coffee"],
        sourceHash: "syn-hash-1",
      },
      {
        entityId: p2.id,
        entityKind: "product",
        title: "Daily Drip Pack",
        subtitle: null,
        body: "Ground espresso roast for travel",
        normalizedText: "daily drip pack ground espresso roast for travel",
        searchVector: sql`to_tsvector('english', 'Daily Drip Pack Ground espresso roast for travel')`,
        aliases: [],
        keywords: [],
        sourceHash: "syn-hash-2",
      },
    ]);
    await q.execute(sql`
      UPDATE "SearchDocument" d
      SET "nameTags" = tags."nameTags", "noteTags" = tags."noteTags"
      FROM (
        SELECT s.id, name_tags."nameTags", note_tags."noteTags"
        FROM "SearchDocument" s ${searchTagsLateralSql("s")}
      ) tags
      WHERE d.id = tags.id`);

    const hits = await findLexicalSearchCandidates(db, {
      query: "espresso",
      limit: 10,
    });
    expect(hits.map((h) => h.entityId)).toEqual([p1.id, p2.id]);
    expect(hits[0]!.matchKind).toBe("exact");
    expect(hits[1]!.matchKind).toBe("text");

    const prefixOnly = await findLexicalSearchCandidates(db, {
      query: "synthetic espresso",
      limit: 1,
    });
    expect(prefixOnly.map((h) => h.entityId)).toEqual([p1.id]);

    const fuzzy = await findLexicalSearchCandidates(db, {
      query: "synthetic espreso blend",
      limit: 5,
    });
    expect(
      fuzzy.some((h) => h.entityId === p1.id && h.matchKind === "fuzzy"),
    ).toBe(true);

    const grouped = await findGroupedSearchHits(db, {
      query: "espresso",
      limit: 10,
    });
    expect(grouped.countsByKind.product).toBe(2);
    expect(grouped.diagnostics.directCount).toBe(2);
    expect(grouped.groups.map((g) => g.primary.id)).toEqual([
      p1.shortcode,
      p2.shortcode,
    ]);
  });
});
