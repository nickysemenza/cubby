import {
  parseShortcodeFor,
  type ExpenseId,
  type ShipmentId,
} from "@cubby/schemas/identifiers";
import { HOUSEHOLD_PROJECT_SHORTCODE } from "@cubby/schemas/project-fields";
import type { ShipmentEvidence } from "@cubby/schemas/shipment-evidence";
import { and, eq, isNull } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { expenseJointAllocationSql } from "~/domains/expense/server/repo/expense-project-allocation";
import { refreshExpenseShares } from "~/domains/expense/server/repo/expense-share-store";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { productListFactsSink } from "~/domains/product/server/repo/list-facts";
import { computeProductReadFacts } from "~/domains/product/server/repo/read-facts";
import { loadProjectSubtreeRollups } from "~/domains/project/server/repo/subtree";
import {
  memberImportWorld,
  retainedMailFixture,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import {
  refreshShipmentSellers,
  shipmentSellerComputedSql,
} from "~/domains/shipment/server/repo/shipment-vendor";
import { mergeVendors } from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import {
  email,
  expense,
  expenseShare,
  product,
  productCategory,
  productReadSnapshot,
  project,
  projectReadSnapshot,
  shipment,
  spendingCategory,
  vendor,
} from "~/server/db/schema";
import {
  derivedSink,
  isDerivedSink,
  type DerivedComputes,
} from "~/server/generic/derived/repo/compute";
import { drainDerivedWrites } from "~/server/generic/derived/service/drain";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import { insertEntityFixtures } from "~/server/testing/repo.fixtures";
import { derivedComputes } from "~/server/workflows/derived-computes";

const trackingPacket = (trackingNumber: string): ShipmentEvidence => ({
  shipmentId: null,
  sourceShipmentKey: trackingNumber,
  distinctPackageEvidence: null,
  carrierId: null,
  carrierName: "Synthetic Carrier",
  trackingNumber,
  extraTrackingNumbers: [],
  purpose: "incoming",
  observations: [
    {
      sourceEventKey: `scan-${trackingNumber}`,
      kind: "carrier_possession",
      timeBasis: "stated_event",
      time: { kind: "instant", value: "2026-07-01T12:00:00Z" },
      rawStatus: "In transit",
      location: null,
      carrierId: null,
      carrierName: "Synthetic Carrier",
      trackingNumber,
    },
  ],
});

describe("whole-table onInsert narrowing through real capture and drain", () => {
  const ctx = withTestDb();
  let queue: ReturnType<typeof captureBackgroundQueue>;

  beforeEach(() => {
    queue = captureBackgroundQueue();
  });

  afterEach(() => queue.restore());

  function instrumentedComputes() {
    const calls = new Map<string, string[][]>();
    const record = (key: string, ids: readonly string[]) => {
      const list = calls.get(key) ?? [];
      list.push([...ids]);
      calls.set(key, list);
    };
    const wrapped: Record<string, DerivedComputes[string]> = {};
    for (const [key, compute] of Object.entries(derivedComputes)) {
      if (key === "product.conversionCoverage") {
        wrapped[key] = derivedSink({
          prepare: async () => null,
          publish: async () => {},
        });
        continue;
      }
      if (isDerivedSink(compute)) {
        wrapped[key] = {
          ...compute,
          publish: async (tx, ids, prepared, followUpLimit, options) => {
            record(key, ids);
            await compute.publish(tx, ids, prepared, followUpLimit, options);
          },
        };
      } else {
        wrapped[key] = Object.assign(
          async (db: Parameters<typeof compute>[0], ids: readonly string[]) => {
            record(key, ids);
            return compute(db, ids);
          },
          compute.preparationBatchSize !== undefined
            ? { preparationBatchSize: compute.preparationBatchSize }
            : {},
        );
      }
    }
    return { computes: wrapped as DerivedComputes, calls };
  }

  async function drainAll(computes: DerivedComputes) {
    for (let page = 0; page < 20; page++) {
      if (!(await drainDerivedWrites(ctx.db, computes)).more) return;
    }
    throw new Error("Captured writes did not drain");
  }

  async function expectShipmentSellerMatchesRebuild(shipmentId: ShipmentId) {
    const [stored] = await getDb(ctx.db)
      .select({ seller: shipment.resolvedSellerVendorId })
      .from(shipment)
      .where(eq(shipment.id, shipmentId));
    const { rows: computed } = await unwrapDb(ctx.db).execute<{
      id: string;
      seller_id: string | null;
    }>(shipmentSellerComputedSql([shipmentId]));
    expect(stored?.seller ?? null).toBe(computed[0]?.seller_id ?? null);
    return stored?.seller ?? null;
  }

  it("shipment.seller <- Vendor: skips bare inserts, refreshes when website/senders set, later update, insert+update before drain, and soft-delete/undelete", async () => {
    const { computes, calls } = instrumentedComputes();

    // Seed two unlinked incoming shipments: one from a tracking_page host and one from an email sender.
    const trackingNumberA = "SYNTRACK1001";
    const { shipmentIds: hostShipmentCodes } = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://shop-alpha.example.test/track/1001",
          externalKey: "syn-track-host-1",
          capturedAt: "2026-07-01T12:00:00Z",
          content: `Package ${trackingNumberA} is on the way`,
        },
        purchaseId: null,
        shipments: [trackingPacket(trackingNumberA)],
      },
      ctx.actor,
    );
    const [hostShipment] = await getDb(ctx.db)
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.shortcode, hostShipmentCodes[0]!));

    const world = await memberImportWorld(ctx.db, ctx.actor);
    const trackingNumberB = "SYNTRACK2002";
    const emailChecksum = "a".repeat(64);
    await retainedMailFixture(ctx.db, {
      ledgerPartyId: world.party.id,
      messageId: "syn-seller-msg-1",
      sender: "Synthetic Beta <orders@shop-beta.example.test>",
      subject: "Your package shipped",
      checksum: emailChecksum,
      content: {
        snippet: null,
        bodyText: `Tracking ${trackingNumberB} has shipped.`,
        bodyHtml: null,
      },
    });
    const [noticeEmail] = await getDb(ctx.db)
      .select({ id: email.id, shortcode: email.shortcode })
      .from(email)
      .where(eq(email.messageId, "syn-seller-msg-1"));
    const { shipmentIds: senderShipmentCodes } = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "email",
          emailId: parseShortcodeFor("email", noticeEmail!.shortcode),
          checksum: emailChecksum,
        },
        purchaseId: null,
        shipments: [trackingPacket(trackingNumberB)],
      },
      ctx.actor,
    );
    const [senderShipment] = await getDb(ctx.db)
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.shortcode, senderShipmentCodes[0]!));

    await drainAll(computes);
    expect(
      await expectShipmentSellerMatchesRebuild(hostShipment!.id),
    ).toBeNull();
    expect(
      await expectShipmentSellerMatchesRebuild(senderShipment!.id),
    ).toBeNull();

    // 1. Irrelevant Vendor insert (name only, no website / orderEmailSenders) refreshes nothing.
    calls.clear();
    const bareVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Bare Vendor",
    });
    await drainAll(computes);
    expect(calls.get("shipment.seller") ?? []).toEqual([]);
    expect(
      await expectShipmentSellerMatchesRebuild(hostShipment!.id),
    ).toBeNull();

    // 2. Later update adding website to that Vendor refreshes and resolves hostShipment.
    calls.clear();
    await getDb(ctx.db)
      .update(vendor)
      .set({ website: "https://shop-alpha.example.test" })
      .where(eq(vendor.id, bareVendor.id));
    await drainAll(computes);
    expect(calls.get("shipment.seller")?.flat()).toContain(hostShipment!.id);
    expect(await expectShipmentSellerMatchesRebuild(hostShipment!.id)).toBe(
      bareVendor.id,
    );

    // 3. Soft-delete then undelete on the Vendor both refresh and match full rebuild.
    calls.clear();
    await getDb(ctx.db)
      .update(vendor)
      .set({ deletedAt: new Date("2026-07-02T00:00:00Z") })
      .where(eq(vendor.id, bareVendor.id));
    await drainAll(computes);
    expect(calls.get("shipment.seller")?.flat()).toContain(hostShipment!.id);
    expect(
      await expectShipmentSellerMatchesRebuild(hostShipment!.id),
    ).toBeNull();

    calls.clear();
    await getDb(ctx.db)
      .update(vendor)
      .set({ deletedAt: null })
      .where(eq(vendor.id, bareVendor.id));
    await drainAll(computes);
    expect(calls.get("shipment.seller")?.flat()).toContain(hostShipment!.id);
    expect(await expectShipmentSellerMatchesRebuild(hostShipment!.id)).toBe(
      bareVendor.id,
    );

    // 4. Relevant Vendor insert with orderEmailSenders refreshes immediately.
    calls.clear();
    const senderVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Beta Shop",
      orderEmailSenders: ["orders@shop-beta.example.test"],
    });
    await drainAll(computes);
    expect(calls.get("shipment.seller")?.flat()).toContain(senderShipment!.id);
    expect(await expectShipmentSellerMatchesRebuild(senderShipment!.id)).toBe(
      senderVendor.id,
    );

    // 5. Insert (bare) THEN update (sets website) BEFORE ONE DRAIN still refreshes!
    const trackingNumberC = "SYNTRACK3003";
    const { shipmentIds: gammaShipmentCodes } = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://shop-gamma.example.test/track/3003",
          externalKey: "syn-track-host-3",
          capturedAt: "2026-07-01T14:00:00Z",
          content: `Package ${trackingNumberC} in transit`,
        },
        purchaseId: null,
        shipments: [trackingPacket(trackingNumberC)],
      },
      ctx.actor,
    );
    const [gammaShipment] = await getDb(ctx.db)
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.shortcode, gammaShipmentCodes[0]!));
    await drainAll(computes);

    calls.clear();
    const gammaVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Gamma Shop",
    });
    await getDb(ctx.db)
      .update(vendor)
      .set({ website: "https://shop-gamma.example.test" })
      .where(eq(vendor.id, gammaVendor.id));
    await drainAll(computes);
    expect(calls.get("shipment.seller")?.flat()).toContain(gammaShipment!.id);
    expect(await expectShipmentSellerMatchesRebuild(gammaShipment!.id)).toBe(
      gammaVendor.id,
    );

    // 6. Merging a seller Vendor into a bare survivor Vendor refreshes and transfers seller attribution.
    calls.clear();
    const mergeSurvivor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Merge Survivor",
    });
    await drainAll(computes);
    expect(calls.get("shipment.seller") ?? []).toEqual([]);

    calls.clear();
    await mergeVendors(
      ctx.db,
      {
        keepId: parseShortcodeFor("vendor", mergeSurvivor.shortcode),
        mergeIds: [parseShortcodeFor("vendor", gammaVendor.shortcode)],
      },
      ctx.actor,
    );
    await drainAll(computes);
    expect(calls.get("shipment.seller")?.flat()).toContain(gammaShipment!.id);
    expect(await expectShipmentSellerMatchesRebuild(gammaShipment!.id)).toBe(
      mergeSurvivor.id,
    );

    // Full rebuild parity check.
    expect(
      await refreshShipmentSellers(ctx.db, [
        hostShipment!.id,
        senderShipment!.id,
        gammaShipment!.id,
      ]),
    ).toBe(0);
  });

  it("product.readFacts and product.listFacts <- ProductCategory: skips inserts, refreshes on link/update/insert+link+update, and matches rebuild", async () => {
    const { computes, calls } = instrumentedComputes();

    const prod = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Widget",
      price: 25,
    });
    await drainAll(computes);

    const readFactsOf = async (id: string) => {
      const [row] = await getDb(ctx.db)
        .select({ readFacts: productReadSnapshot.readFacts })
        .from(productReadSnapshot)
        .where(eq(productReadSnapshot.entityId, id));
      return row?.readFacts as
        | {
            workFacts: { priced: boolean };
            pricing: { effectivePrice: number | null };
          }
        | undefined;
    };
    expect((await readFactsOf(prod.id))?.workFacts.priced).toBe(true);

    // Look up the seeded services root category (unique per live feature).
    const [servicesRoot] = await getDb(ctx.db)
      .select({ id: productCategory.id })
      .from(productCategory)
      .where(
        and(
          eq(productCategory.feature, "services"),
          isNull(productCategory.deletedAt),
        ),
      );
    expect(servicesRoot).toBeDefined();

    // 1. Inserting an unreferenced ProductCategory (even under services) refreshes nothing.
    calls.clear();
    const serviceCat = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic Service Child Cat",
      parentId: servicesRoot!.id,
    });
    await drainAll(computes);
    expect(calls.get("product.readFacts") ?? []).toEqual([]);
    expect(calls.get("product.listFacts") ?? []).toEqual([]);

    // 2. Linking the product to serviceCat refreshes both readFacts and listFacts.
    calls.clear();
    await getDb(ctx.db)
      .update(product)
      .set({ categoryId: serviceCat.id })
      .where(eq(product.id, prod.id));
    await drainAll(computes);
    expect(calls.get("product.readFacts")?.flat()).toContain(prod.id);
    expect(calls.get("product.listFacts")?.flat()).toContain(prod.id);
    expect((await readFactsOf(prod.id))?.workFacts.priced).toBe(false);

    // 3. Updating parentId on the linked ProductCategory refreshes both.
    calls.clear();
    await getDb(ctx.db)
      .update(productCategory)
      .set({ parentId: null })
      .where(eq(productCategory.id, serviceCat.id));
    await drainAll(computes);
    expect(calls.get("product.readFacts")?.flat()).toContain(prod.id);
    expect(calls.get("product.listFacts")?.flat()).toContain(prod.id);
    expect((await readFactsOf(prod.id))?.workFacts.priced).toBe(true);

    // 4. Insert a new mid-level category + reparent serviceCat under it + attach mid-level to servicesRoot before one drain.
    calls.clear();
    const parentCat = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic Parent Service Cat",
    });
    await getDb(ctx.db)
      .update(productCategory)
      .set({ parentId: parentCat.id })
      .where(eq(productCategory.id, serviceCat.id));
    await getDb(ctx.db)
      .update(productCategory)
      .set({ parentId: servicesRoot!.id })
      .where(eq(productCategory.id, parentCat.id));
    await drainAll(computes);
    expect(calls.get("product.readFacts")?.flat()).toContain(prod.id);
    expect(calls.get("product.listFacts")?.flat()).toContain(prod.id);
    expect((await readFactsOf(prod.id))?.workFacts.priced).toBe(false);

    // Parity with full rebuild.
    const rebuilt = await computeProductReadFacts(ctx.db, [prod.id]);
    expect(await readFactsOf(prod.id)).toEqual(rebuilt.get(prod.id)?.value);
    const [beforeList] = await getDb(ctx.db)
      .select({
        expenseTotalCents: productReadSnapshot.expenseTotalCents,
        expenseCount: productReadSnapshot.expenseCount,
        quantityVarianceState: productReadSnapshot.quantityVarianceState,
      })
      .from(productReadSnapshot)
      .where(eq(productReadSnapshot.entityId, prod.id));
    await productListFactsSink.publish(ctx.db, [prod.id], [prod.id], 0);
    const [afterList] = await getDb(ctx.db)
      .select({
        expenseTotalCents: productReadSnapshot.expenseTotalCents,
        expenseCount: productReadSnapshot.expenseCount,
        quantityVarianceState: productReadSnapshot.quantityVarianceState,
      })
      .from(productReadSnapshot)
      .where(eq(productReadSnapshot.entityId, prod.id));
    expect(beforeList).toEqual(afterList);
  });

  it("expense.shares <- SpendingCategory: skips inserts, refreshes on link/delete/undelete, and matches rebuild", async () => {
    const { computes, calls } = instrumentedComputes();

    const exp = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Synthetic Expense",
      costType: "materials",
      trade: "planning",
      lineKind: "principal",
      cost: 1500n,
      date: "2026-07-05",
    });
    await drainAll(computes);

    const shareCategoryOf = async (expenseId: ExpenseId) => {
      const [row] = await getDb(ctx.db)
        .select({ spendingCategoryId: expenseShare.spendingCategoryId })
        .from(expenseShare)
        .where(eq(expenseShare.expenseId, expenseId));
      return row?.spendingCategoryId ?? null;
    };

    // 1. Inserting an unreferenced SpendingCategory refreshes nothing.
    calls.clear();
    const cat = await insertFieldsFixture(ctx.db, "spendingCategory", {
      name: "Synthetic Tools",
    });
    await drainAll(computes);
    expect(calls.get("expense.shares") ?? []).toEqual([]);

    // 2. Linking the Expense to the category refreshes shares.
    calls.clear();
    await getDb(ctx.db)
      .update(expense)
      .set({ spendingCategoryId: cat.id })
      .where(eq(expense.id, exp.id));
    await drainAll(computes);
    expect(calls.get("expense.shares")?.flat()).toContain(exp.id);
    expect(await shareCategoryOf(exp.id)).toBe(cat.id);

    // 3. Soft-deleting then undeleting the SpendingCategory refreshes shares.
    calls.clear();
    await getDb(ctx.db)
      .update(spendingCategory)
      .set({ deletedAt: new Date("2026-07-06T00:00:00Z") })
      .where(eq(spendingCategory.id, cat.id));
    await drainAll(computes);
    expect(calls.get("expense.shares")?.flat()).toContain(exp.id);
    expect(await shareCategoryOf(exp.id)).toBeNull();

    calls.clear();
    await getDb(ctx.db)
      .update(spendingCategory)
      .set({ deletedAt: null })
      .where(eq(spendingCategory.id, cat.id));
    await drainAll(computes);
    expect(calls.get("expense.shares")?.flat()).toContain(exp.id);
    expect(await shareCategoryOf(exp.id)).toBe(cat.id);

    // 4. Insert a new SpendingCategory + link Expense + soft-delete before one drain.
    calls.clear();
    const cat2 = await insertFieldsFixture(ctx.db, "spendingCategory", {
      name: "Synthetic Supplies",
    });
    await getDb(ctx.db)
      .update(expense)
      .set({ spendingCategoryId: cat2.id })
      .where(eq(expense.id, exp.id));
    await getDb(ctx.db)
      .update(spendingCategory)
      .set({ deletedAt: new Date("2026-07-07T00:00:00Z") })
      .where(eq(spendingCategory.id, cat2.id));
    await drainAll(computes);
    expect(calls.get("expense.shares")?.flat()).toContain(exp.id);
    expect(await shareCategoryOf(exp.id)).toBeNull();

    // Parity with live allocation and full rebuild.
    const { rows: live } = await unwrapDb(ctx.db).execute<{
      spendingCategoryId: string | null;
    }>(expenseJointAllocationSql([exp.id]));
    expect(await shareCategoryOf(exp.id)).toBe(
      live[0]?.spendingCategoryId ?? null,
    );
    await refreshExpenseShares(ctx.db, [exp.id]);
    expect(await shareCategoryOf(exp.id)).toBe(
      live[0]?.spendingCategoryId ?? null,
    );
  });

  it("project.rollups <- Household inputs: skips irrelevant inserts, refreshes food/purchase expenses, later update, insert+update before drain, and matches rebuild", async () => {
    const { computes, calls } = instrumentedComputes();

    // Ensure the canonical household project exists (PRJ-HSHD).
    let [household] = await getDb(ctx.db)
      .select({ id: project.id })
      .from(project)
      .where(eq(project.shortcode, HOUSEHOLD_PROJECT_SHORTCODE));
    if (!household) {
      const [inserted] = await insertEntityFixtures(
        ctx.db,
        project,
        "project",
        [
          {
            shortcode: HOUSEHOLD_PROJECT_SHORTCODE,
            name: "Synthetic Household",
          },
        ],
      );
      if (!inserted) throw new Error("Expected household project fixture");
      household = { id: inserted.id };
    }

    const [foodCat] = await getDb(ctx.db)
      .select({ id: productCategory.id })
      .from(productCategory)
      .where(
        and(
          eq(productCategory.feature, "food"),
          isNull(productCategory.deletedAt),
        ),
      );
    expect(foodCat).toBeDefined();
    const foodProd = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Oats",
      categoryId: foodCat!.id,
    });
    await drainAll(computes);

    const householdSpent = async () => {
      const [row] = await getDb(ctx.db)
        .select({ rollups: projectReadSnapshot.rollups })
        .from(projectReadSnapshot)
        .where(eq(projectReadSnapshot.entityId, household.id));
      const parsed = row?.rollups as
        | { rollup: { spent: number; expenseCount: number } }
        | undefined;
      return parsed?.rollup ?? null;
    };
    const householdCalls = () =>
      (calls.get("project.rollups") ?? [])
        .flat()
        .filter((id) => id === household.id);

    const baseline = await householdSpent();
    expect(baseline?.expenseCount).toBe(0);

    // 1. Irrelevant inserts on Purchase, Product, ProductCategory, Project, and standalone Expense refresh PRJ-HSHD 0 times.
    calls.clear();
    const synVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Grocery Store",
    });
    await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: synVendor.id,
    });
    await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Unlinked Product",
    });
    await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic Unlinked Cat",
    });
    await insertFieldsFixture(ctx.db, "project", {
      name: "Synthetic Side Project",
    });
    const standaloneExp = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Synthetic Standalone Expense",
      costType: "materials",
      trade: "planning",
      lineKind: "principal",
      cost: 1000n,
      date: "2026-07-08",
    });
    await drainAll(computes);
    expect(householdCalls()).toEqual([]);

    // 2. Relevant Expense insert with productId pointing to foodProd refreshes PRJ-HSHD.
    calls.clear();
    await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Synthetic Food Line",
      costType: "materials",
      trade: "planning",
      lineKind: "principal",
      cost: 1200n,
      date: "2026-07-08",
      productId: foodProd.id,
    });
    await drainAll(computes);
    expect(householdCalls()).toEqual([household.id]);
    expect(await householdSpent()).toMatchObject({
      spent: 12,
      expenseCount: 1,
    });

    // 3. Later update attaching foodProd to standaloneExp refreshes PRJ-HSHD.
    calls.clear();
    await getDb(ctx.db)
      .update(expense)
      .set({ productId: foodProd.id })
      .where(eq(expense.id, standaloneExp.id));
    await drainAll(computes);
    expect(householdCalls()).toEqual([household.id]);
    expect(await householdSpent()).toMatchObject({
      spent: 22,
      expenseCount: 2,
    });

    // 4. Insert standalone Expense (irrelevant) THEN update to set productId BEFORE ONE DRAIN refreshes PRJ-HSHD.
    calls.clear();
    const coalescedExp = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Synthetic Coalesced Line",
      costType: "materials",
      trade: "planning",
      lineKind: "principal",
      cost: 800n,
      date: "2026-07-09",
    });
    await getDb(ctx.db)
      .update(expense)
      .set({ productId: foodProd.id })
      .where(eq(expense.id, coalescedExp.id));
    await drainAll(computes);
    expect(householdCalls()).toEqual([household.id]);
    expect(await householdSpent()).toMatchObject({
      spent: 30,
      expenseCount: 3,
    });

    // 5. Relevant adjustment Expense insert with only purchaseId set (productId null) on a food purchase refreshes PRJ-HSHD.
    const foodPurchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: synVendor.id,
    });
    await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Synthetic Food Purchase Item",
      costType: "materials",
      trade: "planning",
      lineKind: "principal",
      cost: 2000n,
      date: "2026-07-10",
      purchaseId: foodPurchase.id,
      productId: foodProd.id,
    });
    await drainAll(computes);

    calls.clear();
    await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Synthetic Food Purchase Tax",
      costType: "materials",
      lineKind: "tax",
      cost: 200n,
      date: "2026-07-10",
      purchaseId: foodPurchase.id,
    });
    await drainAll(computes);
    expect(householdCalls()).toEqual([household.id]);
    expect(await householdSpent()).toMatchObject({
      spent: 52,
      expenseCount: 5,
    });

    // Parity with full rebuild.
    const rebuilt = await loadProjectSubtreeRollups(ctx.db, [household.id]);
    const own = rebuilt.ownRollups.get(household.id);
    expect(await householdSpent()).toMatchObject({
      spent: own?.spent,
      expenseCount: own?.expenseCount,
    });
  });
});
