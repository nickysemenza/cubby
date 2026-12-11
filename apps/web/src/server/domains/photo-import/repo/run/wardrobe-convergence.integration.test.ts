import {
  parseEntityId,
  parseShortcodeFor,
  type LedgerPartyId,
} from "@cubby/schemas/identifiers";
import { importExtractionOutcome } from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/shared";
import { and, eq } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  expense,
  financialTransaction,
  inventoryEntry,
  photoRunImage,
  product,
  run as runTable,
} from "~/server/db/schema";
import { createPurchaseEventRecord } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { convergePhysicalCopyAcquisitionLinks } from "~/server/domains/inventory/repo/acquisition-convergence";
import { commitPhotoGroup } from "~/server/domains/photo-import/repo/run/writer";
import { updateProduct } from "~/server/domains/product/repo/crud";
import {
  evaluateProvenIdentityMatch,
  extractOrderLineStructuredFields,
} from "~/server/domains/product/repo/proven-identity";
import { commitPurchaseImport } from "~/server/domains/purchase-import/operations/import-orders";
import {
  memberImport,
  prepareMemberImport,
} from "~/server/domains/purchase-import/operations/order-import.fixtures";
import {
  reconsiderAllUnboundOrderLines,
  reconsiderRetainedImportProductsForProducts,
} from "~/server/domains/purchase-import/repo/retained-product-reconsideration";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { readRetailerShortlist } from "~/server/domains/work/repo/retailer-shortlist";
import { buildCrudServices } from "~/server/http/request-context";
import { createImageFixture } from "~/server/testing/repo.fixtures";

async function seedPhotoRunWithImage(
  ctx: ReturnType<typeof withTestDb>,
  party: { id: LedgerPartyId; shortcode: string; name: string },
  suffix: string,
) {
  const image = await createImageFixture(
    ctx.db,
    `synthetic-wardrobe-${suffix}-${crypto.randomUUID()}`,
  );
  const runId = await ensureRun(ctx.db, ctx.actor, {
    purpose: "photo_inventory",
    trigger: "manual",
    execution: false,
  });
  const [run] = await getDb(ctx.db)
    .update(runTable)
    .set({
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic Wardrobe Member",
      actorEmail: "wardrobe@example.com",
      actorLedgerPartyShortcode: party.shortcode,
      actorLedgerPartyName: party.name,
      actorLedgerPartyKind: "member",
      agentSessionId: `synthetic-wardrobe-run:${suffix}:${runId}`,
      purpose: "photo_inventory",
      trigger: "manual",
      status: "running",
    })
    .where(eq(runTable.id, runId))
    .returning();
  if (!run) throw new Error("fixture: run not created");
  await getDb(ctx.db)
    .insert(photoRunImage)
    .values({
      runId,
      workKey: image.id,
      imageId: parseEntityId("image", image.id),
      position: 0,
      state: "pending",
      targetFingerprint: `synthetic-fingerprint-${suffix}-${crypto.randomUUID()}`,
    });
  return {
    runShortcode: parseShortcodeFor("run", run.shortcode),
    imageShortcode: parseShortcodeFor("image", image.shortcode),
  };
}

describe("order-independent Wardrobe convergence (3 arrival orders)", () => {
  const ctx = withTestDb();

  it("Order 1: photos first -> itemized purchase later converges onto 1 Product and links sourceExpenseId", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Member A",
      kind: "member" as const,
      userId: ctx.actor.userId,
    });
    const home = await insertWithShortcode(ctx.db, "location", {
      name: "Synthetic Home",
      type: "house",
    });
    const closet = await insertWithShortcode(ctx.db, "location", {
      name: "Synthetic Hall Closet",
      type: "room",
      parentId: home.id,
    });
    const brand = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Alpine Co",
    });

    // 1. Photos arrive first: create Product with structured apparel facts + receive InventoryEntry (qty 1).
    const { runShortcode, imageShortcode } = await seedPhotoRunWithImage(
      ctx,
      member,
      "order-1",
    );
    const photoResult = await commitPhotoGroup(
      ctx.db,
      buildCrudServices,
      {
        runId: runShortcode,
        groupKey: "jacket-order-1",
        images: [{ id: imageShortcode, purpose: "item" }],
        product: {
          kind: "create",
          create: {
            name: "Synthetic Alpine Co Ridge Shell Jacket",
            brandId: parseShortcodeFor("vendor", brand.shortcode),
            model: "RIDGE-AR",
          },
        },
        inventory: {
          locationId: parseShortcodeFor("location", closet.shortcode),
          quantity: 1,
        },
        review: {
          observedName: "Synthetic Alpine Co Ridge Shell Jacket",
          unresolvedReason: null,
          stockIntent: "receive",
        },
      },
      ctx.actor,
    );
    expect(photoResult.outcome).toBe("committed");
    expect(photoResult.productId).toBeTruthy();
    expect(photoResult.inventoryId).toBeTruthy();

    const [photoProduct] = await getDb(ctx.db)
      .select()
      .from(product)
      .where(
        and(eq(product.shortcode, photoResult.productId!), notDeleted(product)),
      );
    expect(photoProduct).toBeTruthy();

    // Enrich structured apparel fields on the photo Product.
    await updateProduct(
      ctx.db,
      photoProduct!.id,
      {
        sizeSystem: "Alpha",
        size: "M",
        color: "Slate",
        fit: "Regular",
        materialComposition: "100% Recycled Nylon",
        season: "Winter",
      },
      ctx.actor,
    );

    // 2. Later, itemized purchase arrives initially unbound (`unresolved` automatic abstention): structured model RIDGE-AR, title-derived size M and color Slate.
    await memberImport(
      ctx.db,
      { ...ctx.actor, channel: "system" },
      {
        key: "synthetic-order-1",
        orders: [
          {
            stableOrderId: "synthetic-order-1",
            vendorId: parseShortcodeFor("vendor", brand.shortcode),
            source: {
              kind: "receipt_photo",
              externalKey: "synthetic:order-1",
              checksum: "1".repeat(64),
            },
            extraction: importExtractionOutcome.parse({
              status: "ready",
              candidate: {
                orderId: "SYN-ORD-1001",
                orderedAt: "2026-02-10T12:00:00Z",
                merchant: "Synthetic Alpine Co",
                currency: "USD",
                printedGrandTotal: 249.5,
                lines: [
                  {
                    title: "Synthetic Alpine Co RIDGE-AR Shell - M Slate",
                    model: "RIDGE-AR",
                    amount: 249.5,
                    quantity: 1,
                    lineKind: "principal",
                    costType: "materials",
                  },
                ],
                payments: [],
                allShipmentsDelivered: true,
              },
            }),
            resolutions: [{ kind: "unresolved", reason: "Initial abstention" }],
          },
        ],
      },
    );

    // A dry-run household sweep reports the proven binding without writing it.
    const preview = await reconsiderAllUnboundOrderLines(ctx.db, {
      dryRun: true,
    });
    expect(preview).toMatchObject({ scanned: 1, bound: 1, remaining: 0 });

    // Reconsideration proves brand + model + color + size live and converges.
    const reconsidered = await reconsiderRetainedImportProductsForProducts(
      ctx.db,
      ctx.actor,
      [photoProduct!.id],
    );
    expect(reconsidered.boundCount).toBe(1);

    // Assert final converged state: 1 Product, 1 InventoryEntry with sourceExpenseId linked, zero duplicate stock, accurate net spend!
    const liveProducts = await getDb(ctx.db)
      .select()
      .from(product)
      .where(notDeleted(product));
    const liveInventory = await getDb(ctx.db)
      .select()
      .from(inventoryEntry)
      .where(
        and(
          eq(inventoryEntry.productId, photoProduct!.id),
          notDeleted(inventoryEntry),
        ),
      );
    const liveExpenses = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(and(eq(expense.productId, photoProduct!.id), notDeleted(expense)));

    expect(liveProducts).toHaveLength(1);
    expect(liveInventory).toHaveLength(1);
    expect(liveInventory[0]!.amountValue).toBe(1);
    expect(liveExpenses).toHaveLength(1);
    expect(liveExpenses[0]!.cost).toBe(moneyToMinor(249.5));
    expect(liveInventory[0]!.sourceExpenseId).toBe(liveExpenses[0]!.id);
    expect(liveInventory[0]!.sourcePurchaseId).toBe(
      liveExpenses[0]!.purchaseId,
    );
  });

  it("Order 2: itemized purchase first -> photos later converges onto 1 Product and links sourceExpenseId", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Member B",
      kind: "member" as const,
      userId: ctx.actor.userId,
    });
    const home = await insertWithShortcode(ctx.db, "location", {
      name: "Synthetic Home B",
      type: "house",
    });
    const closet = await insertWithShortcode(ctx.db, "location", {
      name: "Synthetic Bedroom Closet",
      type: "room",
      parentId: home.id,
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Knitwear Mill",
    });

    // 1. Itemized purchase arrives first and creates the Product + Expense.
    await memberImport(ctx.db, ctx.actor, {
      key: "synthetic-order-2",
      orders: [
        {
          stableOrderId: "synthetic-order-2",
          vendorId: parseShortcodeFor("vendor", vendor.shortcode),
          source: {
            kind: "receipt_photo",
            externalKey: "synthetic:order-2",
            checksum: "2".repeat(64),
          },
          extraction: importExtractionOutcome.parse({
            status: "ready",
            candidate: {
              orderId: "SYN-ORD-2002",
              orderedAt: "2026-03-01T12:00:00Z",
              merchant: "Synthetic Knitwear Mill",
              currency: "USD",
              printedGrandTotal: 145,
              lines: [
                {
                  title: "Synthetic Merino Crewneck Navy L",
                  amount: 145,
                  quantity: 1,
                  lineKind: "principal",
                  costType: "materials",
                },
              ],
              payments: [],
              allShipmentsDelivered: true,
            },
          }),
          resolutions: [{ kind: "new" }],
        },
      ],
    });

    const [createdProduct] = await getDb(ctx.db)
      .select()
      .from(product)
      .where(notDeleted(product));
    expect(createdProduct).toBeTruthy();

    // 2. Later, wardrobe photo arrives and attaches to the existing Product while receiving qty 1.
    const { runShortcode, imageShortcode } = await seedPhotoRunWithImage(
      ctx,
      member,
      "order-2",
    );
    const photoResult = await commitPhotoGroup(
      ctx.db,
      buildCrudServices,
      {
        runId: runShortcode,
        groupKey: "sweater-order-2",
        images: [{ id: imageShortcode, purpose: "item" }],
        product: {
          kind: "existing",
          existingId: parseShortcodeFor("product", createdProduct!.shortcode),
        },
        inventory: {
          locationId: parseShortcodeFor("location", closet.shortcode),
          quantity: 1,
        },
        review: {
          observedName: "Synthetic Merino Crewneck Navy L",
          unresolvedReason: null,
          stockIntent: "receive",
        },
      },
      ctx.actor,
    );
    expect(photoResult.outcome).toBe("committed");

    // Assert immediate durable acquisition linking without duplicate stock or Product.
    const liveProducts = await getDb(ctx.db)
      .select()
      .from(product)
      .where(notDeleted(product));
    const liveInventory = await getDb(ctx.db)
      .select()
      .from(inventoryEntry)
      .where(
        and(
          eq(inventoryEntry.productId, createdProduct!.id),
          notDeleted(inventoryEntry),
        ),
      );
    const liveExpenses = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(
        and(eq(expense.productId, createdProduct!.id), notDeleted(expense)),
      );

    expect(liveProducts).toHaveLength(1);
    expect(liveInventory).toHaveLength(1);
    expect(liveInventory[0]!.amountValue).toBe(1);
    expect(liveExpenses).toHaveLength(1);
    expect(liveExpenses[0]!.cost).toBe(moneyToMinor(145));
    expect(liveInventory[0]!.sourceExpenseId).toBe(liveExpenses[0]!.id);
    expect(liveInventory[0]!.sourcePurchaseId).toBe(
      liveExpenses[0]!.purchaseId,
    );
  });

  it("Order 3: bank lump -> photo -> late retailer capture / itemization converges with conserved net spend", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Member C",
      kind: "member" as const,
      userId: ctx.actor.userId,
    });
    const home = await insertWithShortcode(ctx.db, "location", {
      name: "Synthetic Home C",
      type: "house",
    });
    const closet = await insertWithShortcode(ctx.db, "location", {
      name: "Synthetic Mudroom",
      type: "room",
      parentId: home.id,
    });
    const retailer = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Trail Gear",
      orderEvidence: "online_account",
    });
    const retailerShortcode = parseShortcodeFor("vendor", retailer.output.id);
    const card = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Joint Card",
      ledgerPartyId: parseShortcodeFor("ledgerParty", member.shortcode),
    });

    // 1. Bank lump charge arrives first -> unitemized lump Purchase + settled FinancialTransaction.
    const bankCharge = await insertWithShortcode(
      ctx.db,
      "financialTransaction",
      {
        accountId: card.entityId,
        kind: "purchase",
        status: "posted",
        amount: moneyToMinor(189.0),
        postedDate: "2026-04-02",
        merchant: "SYNTHETIC TRAIL GEAR",
      },
    );
    const lumpPurchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: retailer.entityId,
      date: "2026-04-02",
      statedTotal: moneyToMinor(189.0),
      itemizationExpectation: "required",
    });
    await createPurchaseEventRecord(ctx.db, "FinancialTransactionAllocation", {
      transactionId: bankCharge.id,
      purchaseId: lumpPurchase.id,
      amountMinor: moneyToMinor(189.0),
    });

    // 2. Wardrobe photo arrives next -> creates Product (with GTIN + apparel fields) and InventoryEntry (unlinked).
    const { runShortcode, imageShortcode } = await seedPhotoRunWithImage(
      ctx,
      member,
      "order-3",
    );
    const photoResult = await commitPhotoGroup(
      ctx.db,
      buildCrudServices,
      {
        runId: runShortcode,
        groupKey: "boots-order-3",
        images: [{ id: imageShortcode, purpose: "item" }],
        product: {
          kind: "create",
          create: {
            name: "Synthetic Trail Gear Waterproof Boots",
            brandId: retailerShortcode,
            externalIds: [
              {
                source: "gtin",
                kind: "gtin_14",
                externalId: "00012345678905",
              },
            ],
          },
        },
        inventory: {
          locationId: parseShortcodeFor("location", closet.shortcode),
          quantity: 1,
        },
        review: {
          observedName: "Synthetic Trail Gear Waterproof Boots",
          unresolvedReason: null,
          stockIntent: "receive",
        },
      },
      ctx.actor,
    );
    expect(photoResult.outcome).toBe("committed");

    const [photoProduct] = await getDb(ctx.db)
      .select()
      .from(product)
      .where(
        and(eq(product.shortcode, photoResult.productId!), notDeleted(product)),
      );
    expect(photoProduct).toBeTruthy();

    // Verify retailer shortlist reports the unitemized Purchase!
    const shortlist = await readRetailerShortlist(ctx.db, {
      vendorIds: [retailerShortcode],
      includeReceiptOnly: false,
      order: "unitemized_amount",
      limit: 10,
      ordersPerRetailer: 5,
    });
    expect(shortlist.retailers[0]?.openPurchaseCount).toBe(1);

    // 3. Later, retailer itemization arrives targeting the bank lump Purchase (with SKU carrying GTIN).
    await memberImport(
      ctx.db,
      { ...ctx.actor, channel: "system" },
      {
        key: "synthetic-order-3",
        orders: [
          {
            stableOrderId: "synthetic-order-3",
            vendorId: retailerShortcode,
            targetPurchaseId: parseShortcodeFor(
              "purchase",
              lumpPurchase.shortcode,
            ),
            source: {
              kind: "vendor_export",
              externalKey: "synthetic:retailer-capture-3",
              checksum: "3".repeat(64),
            },
            extraction: importExtractionOutcome.parse({
              status: "ready",
              candidate: {
                orderId: "SYN-ORD-3003",
                orderedAt: "2026-04-02T10:00:00Z",
                merchant: "Synthetic Trail Gear",
                currency: "USD",
                printedGrandTotal: 189.0,
                lines: [
                  {
                    title: "Trail Gear All-Weather Hiking Boots",
                    sku: "00012345678905",
                    amount: 189.0,
                    quantity: 1,
                    lineKind: "principal",
                    costType: "materials",
                  },
                ],
                payments: [],
                allShipmentsDelivered: true,
              },
            }),
            resolutions: [{ kind: "unresolved", reason: "Title differs" }],
          },
        ],
      },
    );

    // GTIN-based reconsideration binds the itemized Expense onto the existing photo Product and links sourceExpenseId!
    const reconsidered = await reconsiderRetainedImportProductsForProducts(
      ctx.db,
      ctx.actor,
      [photoProduct!.id],
    );
    expect(reconsidered.boundCount).toBe(1);

    const liveProducts = await getDb(ctx.db)
      .select()
      .from(product)
      .where(notDeleted(product));
    const liveInventory = await getDb(ctx.db)
      .select()
      .from(inventoryEntry)
      .where(
        and(
          eq(inventoryEntry.productId, photoProduct!.id),
          notDeleted(inventoryEntry),
        ),
      );
    const liveExpenses = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(and(eq(expense.productId, photoProduct!.id), notDeleted(expense)));
    const liveBankTx = await getDb(ctx.db)
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.id, bankCharge.id));

    expect(liveProducts).toHaveLength(1);
    expect(liveInventory).toHaveLength(1);
    expect(liveInventory[0]!.amountValue).toBe(1);
    expect(liveExpenses).toHaveLength(1);
    expect(liveExpenses[0]!.cost).toBe(moneyToMinor(189.0));
    expect(liveInventory[0]!.sourceExpenseId).toBe(liveExpenses[0]!.id);
    expect(liveInventory[0]!.sourcePurchaseId).toBe(
      liveExpenses[0]!.purchaseId,
    );
    expect(liveBankTx[0]!.amount).toBe(moneyToMinor(189.0));
  });

  it("SKU-less line auto-binds on a unique proven Product despite a weaker rival", async () => {
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Member D",
      kind: "member" as const,
      userId: ctx.actor.userId,
    });
    const brand = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Fjord Works",
    });
    const proven = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Fjord Works Pine Fleece",
      brandId: brand.id,
      model: "PF-200",
      color: "Grey",
      size: "Medium",
      sizeSystem: "Alpha",
    });
    // Same Brand and model, no recorded color or size: reviewable, never proof.
    await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Fjord Works Pine Fleece Classic",
      brandId: brand.id,
      model: "PF-200",
    });

    const preparation = await prepareMemberImport(
      ctx.db,
      { ...ctx.actor, channel: "system" },
      {
        key: "synthetic-order-4",
        orders: [
          {
            stableOrderId: "synthetic-order-4",
            vendorId: parseShortcodeFor("vendor", brand.shortcode),
            source: {
              kind: "receipt_photo",
              externalKey: "synthetic:order-4",
              checksum: "4".repeat(64),
            },
            extraction: importExtractionOutcome.parse({
              status: "ready",
              candidate: {
                orderId: "SYN-ORD-4004",
                orderedAt: "2026-05-01T12:00:00Z",
                merchant: "Synthetic Fjord Works",
                currency: "USD",
                printedGrandTotal: 88,
                lines: [
                  {
                    title: "Synthetic Fjord Works Pine Fleece - M Gray",
                    model: "PF-200",
                    amount: 88,
                    quantity: 1,
                    lineKind: "principal",
                    costType: "materials",
                  },
                ],
                payments: [],
                allShipmentsDelivered: true,
              },
            }),
          },
        ],
      },
    );
    const [line] = preparation.prepared.orders[0]!.lines;
    expect(line!.requiresProductResolution).toBe(false);
    expect(
      line!.candidates.filter((candidate) => candidate.proofTier === "proven"),
    ).toEqual([
      expect.objectContaining({
        productId: proven.shortcode,
        provenBasis: "brand_model_color_size",
      }),
    ]);

    // Commit omits the line: live proof resolves it instead of refusing.
    await commitPurchaseImport(
      ctx.db,
      { ...preparation.commitInput, resolutions: [] },
      { ...ctx.actor, channel: "system" },
    );

    const liveProducts = await getDb(ctx.db)
      .select()
      .from(product)
      .where(notDeleted(product));
    const bound = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(and(eq(expense.productId, proven.id), notDeleted(expense)));
    expect(liveProducts).toHaveLength(2);
    expect(bound).toHaveLength(1);
    expect(bound[0]!.cost).toBe(moneyToMinor(88));
  });

  it("a new order Product keeps its Brand off when (name, Brand) is already taken", async () => {
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Member E",
      kind: "member" as const,
      userId: ctx.actor.userId,
    });
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Cap Works",
    });
    const title = "Synthetic Cap Works Trail Cap";
    const peer = await insertWithShortcode(ctx.db, "product", {
      name: title,
      brandId: seller.id,
    });
    const order = (suffix: string, resolution: unknown) => ({
      stableOrderId: `synthetic-order-5${suffix}`,
      vendorId: parseShortcodeFor("vendor", seller.shortcode),
      source: {
        kind: "receipt_photo" as const,
        externalKey: `synthetic:order-5${suffix}`,
        checksum: (suffix === "a" ? "5" : "6").repeat(64),
      },
      extraction: importExtractionOutcome.parse({
        status: "ready",
        candidate: {
          orderId: `SYN-ORD-500${suffix}`,
          orderedAt: "2026-06-01T12:00:00Z",
          merchant: "Synthetic Cap Works",
          currency: "USD",
          printedGrandTotal: 24,
          lines: [
            {
              title,
              model: "TC-42",
              amount: 24,
              quantity: 1,
              lineKind: "principal",
              costType: "materials",
            },
          ],
          payments: [],
          allShipmentsDelivered: true,
        },
      }),
      resolutions: [resolution as never],
    });

    // Creation: the seller names itself in the title, but a peer holds the pair.
    await memberImport(ctx.db, ctx.actor, {
      key: "synthetic-order-5a",
      orders: [
        order("a", {
          kind: "new",
          distinctFrom: [
            {
              productId: peer.shortcode,
              url: "https://shop.example/trail-cap-tc-42",
              quote: "Trail Cap style TC-42",
            },
          ],
        }),
      ],
    });
    const [created] = await getDb(ctx.db)
      .select()
      .from(product)
      .where(and(eq(product.model, "TC-42"), notDeleted(product)));
    expect(created).toMatchObject({ name: title, brandId: null });

    // Backfill on a bound Product skips the taken Brand, not the commit.
    await memberImport(ctx.db, ctx.actor, {
      key: "synthetic-order-5b",
      orders: [order("b", { kind: "existing", productId: created!.shortcode })],
    });
    const [after] = await getDb(ctx.db)
      .select()
      .from(product)
      .where(eq(product.id, created!.id));
    expect(after!.brandId).toBeNull();
  });

  it("safety guard: abstains on conflicting apparel variants and ambiguous multi-copy stock", async () => {
    const brandId = crypto.randomUUID();
    const proof = (title: string, candidate: { size: string; color: string }) =>
      evaluateProvenIdentityMatch(
        {
          ...extractOrderLineStructuredFields({ title, model: "RIDGE-AR" }),
          name: title,
          brandId,
        },
        {
          name: "Alpine Shell Jacket",
          brandId,
          model: "RIDGE-AR",
          ...candidate,
        },
      );
    expect(
      proof("Alpine Shell Jacket - Size L Slate", {
        size: "M",
        color: "Slate",
      }),
    ).toMatchObject({ proven: false, variantConflict: true });
    expect(
      proof("Alpine Shell Jacket - M Navy", { size: "M", color: "Black" }),
    ).toMatchObject({ proven: false, variantConflict: true });
    expect(
      proof("Alpine Shell Jacket - M Black", { size: "M", color: "Black" }),
    ).toMatchObject({ proven: true, basis: "brand_model_color_size" });
    // Normalization, not substring search: Medium is M and grey is gray.
    expect(
      proof("Alpine Shell Jacket - Medium Grey", { size: "M", color: "Gray" }),
    ).toMatchObject({ proven: true, basis: "brand_model_color_size" });

    // Ambiguous multi-expense Product must NOT auto-link sourceExpenseId.
    const home = await insertWithShortcode(ctx.db, "location", {
      name: "Synthetic Home Guard",
      type: "house",
    });
    const closet = await insertWithShortcode(ctx.db, "location", {
      name: "Synthetic Guard Closet",
      type: "room",
      parentId: home.id,
    });
    const prod = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Basic White Tee",
    });
    const inv = await insertWithShortcode(ctx.db, "inventory", {
      productId: prod.id,
      locationId: closet.id,
      amountValue: 1,
      amountUnit: "each",
    });
    const ven = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Basics",
    });
    const p1 = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: ven.id,
      date: "2026-01-01",
    });
    const p2 = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: ven.id,
      date: "2026-02-01",
    });
    await insertWithShortcode(ctx.db, "expense", {
      name: "Tee copy 1",
      cost: moneyToMinor(20),
      date: "2026-01-01",
      lineKind: "principal",
      costType: "materials",
      productId: prod.id,
      productQuantity: 1,
      purchaseId: p1.id,
    });
    await insertWithShortcode(ctx.db, "expense", {
      name: "Tee copy 2",
      cost: moneyToMinor(20),
      date: "2026-02-01",
      lineKind: "principal",
      costType: "materials",
      productId: prod.id,
      productQuantity: 1,
      purchaseId: p2.id,
    });

    const result = await convergePhysicalCopyAcquisitionLinks(
      ctx.db,
      [prod.id],
      ctx.actor,
    );
    expect(result.linkedCount).toBe(0);

    const [entryAfter] = await getDb(ctx.db)
      .select()
      .from(inventoryEntry)
      .where(eq(inventoryEntry.id, inv.id));
    expect(entryAfter!.sourceExpenseId).toBeNull();
  });
});
