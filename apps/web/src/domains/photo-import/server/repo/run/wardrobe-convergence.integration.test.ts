import { GTIN_KIND, GTIN_SOURCE } from "@cubby/schemas/external-id";
import {
  parseEntityId,
  parseShortcodeFor,
  type LedgerPartyId,
} from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { importExtractionOutcome } from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { attachExistingImageToEntity } from "~/domains/image/server/repo/image";
import { convergePhysicalCopyAcquisitionLinks } from "~/domains/inventory/server/repo/acquisition-convergence";
import { answerNeedsYouQuestion } from "~/domains/needs-you/server/repo/answer-needs-you";
import { convergeOpenPhotoProposalsForProducts } from "~/domains/photo-import/server/repo/run/converge-open-proposals";
import {
  listPhotoGroupProposals,
  proposePhotoGroups,
} from "~/domains/photo-import/server/repo/run/proposals";
import { commitPhotoGroup } from "~/domains/photo-import/server/repo/run/writer";
import { convergePhotoPurchaseDuplicatesPage } from "~/domains/product/server/operations/converge-duplicates";
import { updateProduct } from "~/domains/product/server/repo/crud";
import { mergeProducts } from "~/domains/product/server/repo/merge";
import { findPhotoPurchaseDuplicatePairs } from "~/domains/product/server/repo/product-identity-convergence";
import {
  evaluateProvenIdentityMatch,
  extractOrderLineStructuredFields,
} from "~/domains/product/server/repo/proven-identity";
import { productOperatorReport } from "~/domains/product/server/repo/report-product-operator";
import { commitPurchaseImport } from "~/domains/purchase-import/server/operations/import-orders";
import {
  memberImport,
  prepareMemberImport,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import {
  reconsiderAllUnboundOrderLines,
  reconsiderRetainedImportProductsForProducts,
} from "~/domains/purchase-import/server/repo/retained-product-reconsideration";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { readRetailerShortlist } from "~/domains/work/server/repo/retailer-shortlist";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { appendDecisions } from "~/server/ai/fields/repo/append-decisions";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  entityExternalId,
  expense,
  externalSource,
  financialTransaction,
  inventoryEntry,
  photoGroupProposal,
  photoRunImage,
  product,
  run as runTable,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { needsYouQuestion } from "~/server/db/tables/needs-you";
import { PHOTO_PURCHASE_DUPLICATE_CLUSTER } from "~/server/generic/data-quality/repo/sql";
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
      coordinatorModel: coordinatorModelFor("photo_inventory"),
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

    // Undoing a repair Run's link leaves a hold that keeps every sweep away.
    const [unbound] = await getDb(ctx.db).select().from(expense);
    const reconsider = () =>
      reconsiderRetainedImportProductsForProducts(ctx.db, ctx.actor, [
        photoProduct!.id,
      ]);
    const hold = {
      channel: "assignment" as const,
      subject: `repairLine:${unbound!.id}`,
      field: "productId",
      value: null,
    };
    await appendDecisions(ctx.db, ctx.actor, [{ ...hold, kind: "none" }]);
    expect((await reconsider()).boundCount).toBe(0);
    await appendDecisions(ctx.db, ctx.actor, [{ ...hold, kind: "release" }]);

    // Reconsideration proves brand + model + color + size live and converges.
    const reconsidered = await reconsider();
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

  it("Order 2 real trigger: purchase-first GTIN in line.sku persists gtin_14 and auto pre-binds later proposePhotoGroups(create) while stripping forged provenMatch", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Member Prebind",
      kind: "member" as const,
      userId: ctx.actor.userId,
    });
    const brand = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Harbor Gear",
    });
    const gtin14 = "00036000291452";

    // Purchase-first with a 12-digit UPC in line.sku -> must persist canonical gtin_14.
    await memberImport(ctx.db, ctx.actor, {
      key: "synthetic-gtin-sku-order",
      orders: [
        {
          stableOrderId: "synthetic-gtin-sku-order",
          vendorId: parseShortcodeFor("vendor", brand.shortcode),
          source: {
            kind: "receipt_photo",
            externalKey: "synthetic:gtin-sku-order",
            checksum: "7".repeat(64),
          },
          extraction: importExtractionOutcome.parse({
            status: "ready",
            candidate: {
              orderId: "SYN-ORD-7001",
              orderedAt: "2026-07-01T12:00:00Z",
              merchant: "Synthetic Harbor Gear",
              currency: "USD",
              printedGrandTotal: 112,
              lines: [
                {
                  title: "Synthetic Harbor Gear Anorak",
                  brand: "Synthetic Harbor Gear",
                  model: "HGA-900",
                  color: "Navy",
                  size: "L",
                  sizeSystem: "Alpha",
                  sku: "036000291452",
                  amount: 112,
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

    const [created] = await getDb(ctx.db)
      .select()
      .from(product)
      .where(and(eq(product.model, "HGA-900"), notDeleted(product)));
    expect(created).toBeTruthy();

    const gtinRows = await getDb(ctx.db)
      .select()
      .from(entityExternalId)
      .where(
        and(
          eq(entityExternalId.entityId, created!.id),
          eq(entityExternalId.source, GTIN_SOURCE),
          eq(entityExternalId.kind, GTIN_KIND),
          notDeleted(entityExternalId),
        ),
      );
    expect(gtinRows.map((row) => row.externalId)).toEqual([gtin14]);

    // Later, an agent proposes a new photo group with `kind: "create"` and the same GTIN.
    // Server must pre-bind it inline to `existing` with `provenMatch` + `observedIdentity`.
    const { runShortcode, imageShortcode } = await seedPhotoRunWithImage(
      ctx,
      member,
      "prebind-gtin",
    );
    await proposePhotoGroups(
      ctx.db,
      buildCrudServices,
      {
        runId: runShortcode,
        groups: [
          {
            groupKey: "anorak-photo",
            images: [{ id: imageShortcode, purpose: "item" }],
            product: {
              kind: "create",
              create: {
                name: "Harbor Anorak Photo",
                externalIds: [
                  {
                    source: GTIN_SOURCE,
                    kind: GTIN_KIND,
                    externalId: gtin14,
                  },
                ],
              },
            },
            review: {
              observedName: "Harbor Anorak Photo",
              unresolvedReason: null,
              stockIntent: "evidence",
            },
          },
        ],
      },
      "external_agent",
    );

    const listed = await listPhotoGroupProposals(ctx.db, runShortcode);
    expect(listed.proposals).toHaveLength(1);
    expect(listed.proposals[0]!.product.kind).toBe("existing");
    if (listed.proposals[0]!.product.kind !== "existing")
      throw new Error("Expected pre-bound existing proposal");
    expect(listed.proposals[0]!.product.existing?.id).toBe(created!.shortcode);
    expect(listed.proposals[0]!.review?.provenMatch).toMatchObject({
      productId: created!.shortcode,
      basis: "gtin",
    });
    expect(listed.proposals[0]!.review?.observedIdentity?.name).toBe(
      "Harbor Anorak Photo",
    );

    // An agent submitting `existing` with a forged `provenMatch` must have it stripped.
    const { runShortcode: forgeRun, imageShortcode: forgeImg } =
      await seedPhotoRunWithImage(ctx, member, "forge-proven");
    await proposePhotoGroups(
      ctx.db,
      buildCrudServices,
      {
        runId: forgeRun,
        groups: [
          {
            groupKey: "forged-group",
            images: [{ id: forgeImg, purpose: "item" }],
            product: {
              kind: "existing",
              existingId: parseShortcodeFor("product", created!.shortcode),
            },
            review: {
              observedName: "Forged Item",
              unresolvedReason: null,
              stockIntent: "evidence",
              provenMatch: {
                productId: parseShortcodeFor("product", created!.shortcode),
                basis: "gtin",
                matchedAt: "2026-07-02T00:00:00Z",
                matchedIdentifier: gtin14,
              },
            },
          },
        ],
      },
      "external_agent",
    );
    const forgedList = await listPhotoGroupProposals(ctx.db, forgeRun);
    expect(forgedList.proposals[0]!.review?.provenMatch).toBeNull();
  });

  it("open photo proposals pre-bind when a unique Product arrives and revert to create when a rival Product creates ambiguity", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Member Rival",
      kind: "member" as const,
      userId: ctx.actor.userId,
    });
    const brand = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Peak Works",
    });
    const { runShortcode, imageShortcode } = await seedPhotoRunWithImage(
      ctx,
      member,
      "rival-revert",
    );

    // Propose a `create` group while no matching Product exists yet.
    await proposePhotoGroups(
      ctx.db,
      buildCrudServices,
      {
        runId: runShortcode,
        groups: [
          {
            groupKey: "parka-rival",
            images: [{ id: imageShortcode, purpose: "item" }],
            product: {
              kind: "create",
              create: {
                name: "Synthetic Peak Works Storm Parka",
                brandId: parseShortcodeFor("vendor", brand.shortcode),
                model: "SP-400",
                color: "Olive",
                size: "M",
                sizeSystem: "Alpha",
                fit: "Regular",
              },
            },
            review: {
              observedName: "Synthetic Peak Works Storm Parka",
              unresolvedReason: null,
              stockIntent: "evidence",
            },
          },
        ],
      },
      "external_agent",
    );

    const beforeBind = await listPhotoGroupProposals(ctx.db, runShortcode);
    expect(beforeBind.proposals[0]!.product.kind).toBe("create");

    // Product A arrives with matching brand + model + color + size -> pre-binds.
    const productA = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Peak Works Storm Parka A",
      brandId: brand.id,
      model: "SP-400",
      color: "Olive",
      size: "M",
    });
    const first = await convergeOpenPhotoProposalsForProducts(ctx.db, {
      productIds: [productA.id],
    });
    expect(first).toMatchObject({ preBound: 1, restaged: 0 });

    // A dry-run repeat reports skipped (0 restaged) — no phantom diffs.
    const dryRepeat = await convergeOpenPhotoProposalsForProducts(ctx.db, {
      productIds: [productA.id],
      dryRun: true,
    });
    expect(dryRepeat).toMatchObject({ preBound: 0, restaged: 0, skipped: 1 });

    // Product B arrives with the same brand + model + color + size -> ambiguity reverts to `create`.
    const productB = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Peak Works Storm Parka B",
      brandId: brand.id,
      model: "SP-400",
      color: "Olive",
      size: "M",
    });
    const rival = await convergeOpenPhotoProposalsForProducts(ctx.db, {
      productIds: [productB.id],
    });
    expect(rival).toMatchObject({ preBound: 0, restaged: 1 });

    const afterRevert = await listPhotoGroupProposals(ctx.db, runShortcode);
    expect(afterRevert.proposals[0]!.product.kind).toBe("create");
    expect(afterRevert.proposals[0]!.review?.provenMatch).toBeNull();
  });

  it("photo veto survives regrouping and merged-product redirects into durable distinct Decisions that block duplicate convergence", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Member Veto",
      kind: "member" as const,
      userId: ctx.actor.userId,
    });
    const brand = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Ridge Co",
    });
    const gtin14 = "00012345678905";
    const prodA = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Ridge Vest Old",
      brandId: brand.id,
      model: "RV-10",
      color: "Black",
      size: "L",
    });
    const prodSurvivor = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Ridge Vest Survivor",
      brandId: brand.id,
      model: "RV-10",
      color: "Black",
      size: "L",
    });
    await getDb(ctx.db)
      .insert(externalSource)
      .values({ slug: GTIN_SOURCE, label: "GTIN" })
      .onConflictDoNothing();
    await getDb(ctx.db).insert(entityExternalId).values({
      entityKind: "product",
      entityId: prodA.id,
      source: GTIN_SOURCE,
      kind: GTIN_KIND,
      externalId: gtin14,
      isPrimary: true,
    });
    const pVeto = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: brand.id,
      date: "2026-07-15",
    });
    await insertWithShortcode(ctx.db, "expense", {
      name: "Synthetic Ridge Vest Survivor",
      cost: moneyToMinor(130),
      date: "2026-07-15",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
      productId: prodSurvivor.id,
      productQuantity: 1,
      purchaseId: pVeto.id,
    });

    // Seed a run with 2 images.
    const { runShortcode, imageShortcode: img1Code } =
      await seedPhotoRunWithImage(ctx, member, "veto-lineage-1");
    const [runRow] = await getDb(ctx.db)
      .select()
      .from(runTable)
      .where(eq(runTable.shortcode, runShortcode));
    const img2 = await createImageFixture(
      ctx.db,
      `synthetic-veto-lineage-2-${crypto.randomUUID()}`,
    );
    const img2Code = parseShortcodeFor("image", img2.shortcode);
    await getDb(ctx.db)
      .insert(photoRunImage)
      .values({
        runId: runRow!.id,
        workKey: img2.id,
        imageId: parseEntityId("image", img2.id),
        position: 1,
        state: "pending",
        targetFingerprint: `synthetic-fp-2-${crypto.randomUUID()}`,
      });

    // Agent proposes img1 -> server pre-binds to prodA (only one with gtin14).
    await proposePhotoGroups(
      ctx.db,
      buildCrudServices,
      {
        runId: runShortcode,
        groups: [
          {
            groupKey: "vest-veto",
            images: [{ id: img1Code, purpose: "item" }],
            product: {
              kind: "create",
              create: {
                name: "Synthetic Ridge Vest Photo",
                externalIds: [
                  { source: GTIN_SOURCE, kind: GTIN_KIND, externalId: gtin14 },
                ],
              },
            },
            review: {
              observedName: "Synthetic Ridge Vest Photo",
              unresolvedReason: null,
              stockIntent: "evidence",
            },
          },
        ],
      },
      "external_agent",
    );

    // Member moves off prodA onto a new Product AND regroups to img2 (carrying img1 in lineage).
    await proposePhotoGroups(
      ctx.db,
      buildCrudServices,
      {
        runId: runShortcode,
        groups: [
          {
            groupKey: "vest-veto",
            images: [{ id: img2Code, purpose: "item" }],
            product: {
              kind: "create",
              create: {
                name: "Synthetic Ridge Vest Distinct Copy",
                brandId: parseShortcodeFor("vendor", brand.shortcode),
                model: "RV-10",
                color: "Black",
                size: "L",
              },
            },
            review: {
              observedName: "Synthetic Ridge Vest Distinct Copy",
              unresolvedReason: null,
              stockIntent: "evidence",
              candidateScopeImageIds: [img1Code, img2Code],
            },
          },
        ],
      },
      "member",
      undefined,
      ctx.actor,
    );

    // Now merge prodA into prodSurvivor BEFORE the photo group commits!
    await mergeProducts(
      ctx.db,
      {
        keepId: parseShortcodeFor("product", prodSurvivor.shortcode),
        mergeIds: [parseShortcodeFor("product", prodA.shortcode)],
      },
      ctx.actor,
    );

    // Commit the regrouped proposal (attaching only img2, while img1's veto lives in lineage).
    const [proposal] = await getDb(ctx.db)
      .select()
      .from(photoGroupProposal)
      .where(
        and(
          eq(photoGroupProposal.runId, runRow!.id),
          eq(photoGroupProposal.groupKey, "vest-veto"),
        ),
      );
    const committed = await commitPhotoGroup(
      ctx.db,
      buildCrudServices,
      {
        runId: runShortcode,
        groupKey: "vest-veto",
        images: [{ id: img2Code, purpose: "item" }],
        product: {
          kind: "create",
          create: {
            name: "Synthetic Ridge Vest Distinct Copy",
            brandId: parseShortcodeFor("vendor", brand.shortcode),
            model: "RV-10",
            color: "Black",
            size: "L",
          },
        },
        review: {
          observedName: "Synthetic Ridge Vest Distinct Copy",
          unresolvedReason: null,
          stockIntent: "evidence",
          candidateScopeImageIds: [img1Code, img2Code],
        },
      },
      ctx.actor,
      proposal ? { id: proposal.id, updatedAt: proposal.updatedAt } : undefined,
    );
    expect(committed.outcome).toBe("committed");

    // Verify a durable `identity`/`distinct` Decision exists between committed Product and prodSurvivor!
    const [committedProd] = await getDb(ctx.db)
      .select()
      .from(product)
      .where(eq(product.shortcode, committed.productId!));
    const [s1, s2] = [
      `product:${committedProd!.id}`,
      `product:${prodSurvivor.id}`,
    ].sort();
    const distinctRows = await getDb(ctx.db)
      .select()
      .from(decision)
      .where(
        and(
          eq(decision.channel, "identity"),
          eq(decision.subject, s1!),
          eq(decision.slot, s2!),
          eq(decision.kind, "distinct"),
        ),
      );
    expect(distinctRows).toHaveLength(1);

    // Duplicate convergence must skip merging (committedProd, prodSurvivor) because of the distinct Decision.
    const sweep = await convergePhotoPurchaseDuplicatesPage(ctx.db, {
      dryRun: false,
      maxMerges: 10,
      maxQuestions: 10,
    });
    expect(sweep.merged).toBe(0);
    expect(sweep.skippedDistinct).toBeGreaterThanOrEqual(1);
  });

  it("duplicate sweep carries apparel fields respecting member-cleared kind:none, opens NeedsYou for inferred pairs, reports product.operator, and merges on merge_same", async () => {
    const brand = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Loom Mill",
    });
    // Pair 1 (proven by brand + model + color + size): keeper has blank
    // materialComposition and member-cleared `fit` (kind: "none").
    const keeper = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Loom Crewneck",
      brandId: brand.id,
      model: "LM-50",
      color: "Slate",
      size: "M",
    });
    const loser = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Loom Crewneck Duplicate",
      brandId: brand.id,
      model: "LM-50",
      color: "Slate",
      size: "M",
      fit: "Regular",
      materialComposition: "100% Merino Wool",
    });
    // Member explicitly cleared `fit` on keeper -> merge must NOT carry loser's `fit`.
    await appendDecisions(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "none",
        subject: `product:${keeper.id}`,
        field: "fit",
        value: null,
      },
    ]);

    // Give keeper (purchase-side) an Expense and loser (photo-side) an attached image
    // so cross-provenance duplicate convergence evaluates them as photo <-> purchase.
    const p = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: brand.id,
      date: "2026-08-01",
    });
    await insertWithShortcode(ctx.db, "expense", {
      name: "Synthetic Loom Crewneck",
      cost: moneyToMinor(95),
      date: "2026-08-01",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
      productId: keeper.id,
      productQuantity: 1,
      purchaseId: p.id,
    });
    const loserImg = await createImageFixture(
      ctx.db,
      `synthetic-dup-loser-${crypto.randomUUID()}`,
      { source: "own" },
    );
    await attachExistingImageToEntity(
      ctx.db,
      {
        imageId: parseShortcodeFor("image", loserImg.shortcode),
        targetId: loser.shortcode,
        purpose: "item",
      },
      ctx.actor,
    );

    // Pair 2 (inferred, NOT proven): same brand + model + color, missing size on photo side.
    const infA = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Loom Ribbed Beanie",
      brandId: brand.id,
      model: "RB-10",
      color: "Charcoal",
      size: "OS",
      kind: "durable",
      stockTracked: true,
      usdaUnavailable: false,
    });
    const infB = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Loom Ribbed Beanie Hat",
      brandId: brand.id,
      model: "RB-10",
      color: "Charcoal",
    });
    await insertWithShortcode(ctx.db, "expense", {
      name: "Synthetic Loom Ribbed Beanie",
      cost: moneyToMinor(35),
      date: "2026-08-01",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
      productId: infA.id,
      productQuantity: 1,
      purchaseId: p.id,
    });
    const infBImg = await createImageFixture(
      ctx.db,
      `synthetic-dup-infb-${crypto.randomUUID()}`,
      { source: "own" },
    );
    await attachExistingImageToEntity(
      ctx.db,
      {
        imageId: parseShortcodeFor("image", infBImg.shortcode),
        targetId: infB.shortcode,
        purpose: "item",
      },
      ctx.actor,
    );

    // Each window has one Product, so the proof must be found across windows.
    let page = await findPhotoPurchaseDuplicatePairs(ctx.db, { limit: 2 });
    expect(page.autoMerge).toEqual([]);
    const provenPairs = [];
    for (let pages = 1; page.nextCatalogWindow && pages < 12; pages++) {
      page = await findPhotoPurchaseDuplicatePairs(ctx.db, {
        limit: 2,
        catalogWindow: page.nextCatalogWindow,
      });
      provenPairs.push(...page.autoMerge);
    }
    expect(page.nextCatalogWindow).toBeNull();
    expect(provenPairs).toMatchObject([
      { photoProduct: { id: loser.id }, purchaseProduct: { id: keeper.id } },
    ]);

    const sweep = await convergePhotoPurchaseDuplicatesPage(ctx.db, {
      dryRun: false,
      maxMerges: 10,
      maxQuestions: 10,
    });
    expect(sweep.merged).toBe(1);
    expect(sweep.questionsOpened).toBe(1);

    // Pair 1 merged cleanly, carrying color/size/material from loser while honoring cleared `fit`.
    const [keeperAfter] = await getDb(ctx.db)
      .select()
      .from(product)
      .where(eq(product.id, keeper.id));
    expect(keeperAfter).toMatchObject({
      color: "Slate",
      size: "M",
      fit: null,
      materialComposition: "100% Merino Wool",
    });
    const [loserAfter] = await getDb(ctx.db)
      .select()
      .from(product)
      .where(eq(product.id, loser.id));
    expect(loserAfter!.deletedAt).not.toBeNull();

    // Pair 2 opened a quiet NeedsYouQuestion and shows up in `product.operator`.
    const [question] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.clusterKey, PHOTO_PURCHASE_DUPLICATE_CLUSTER));
    expect(question).toBeTruthy();

    const operatorReport = await productOperatorReport(ctx.db, infA.shortcode);
    expect(
      operatorReport.blocks.some(
        (b) => b.kind === "records" && b.key === "operator:convergence",
      ),
    ).toBe(true);

    // Answering `same` (`merge_same`) on the NeedsYou card merges infA and infB directly!
    const answered = await answerNeedsYouQuestion(ctx.db, ctx.actor, {
      questionId: question!.id,
      actionId: "same",
    });
    expect(answered.notice).toMatch(/Merged duplicate product/u);

    const remainingBeanies = await getDb(ctx.db)
      .select()
      .from(product)
      .where(and(eq(product.brandId, brand.id), notDeleted(product)));
    // Keeper + 1 surviving beanie = 2 live products under this brand.
    expect(
      remainingBeanies.filter(
        (row) => row.id === infA.id || row.id === infB.id,
      ),
    ).toHaveLength(1);
  });

  it("dry-run convergence never invokes SELECT ... FOR UPDATE and convergeRow refreshes imageIdByCode under the Run lock", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Member Lock Check",
      kind: "member" as const,
      userId: ctx.actor.userId,
    });
    const brand = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Alpine Lab",
    });
    const { runShortcode, imageShortcode } = await seedPhotoRunWithImage(
      ctx,
      member,
      "lock-check",
    );
    const [runRow] = await getDb(ctx.db)
      .select({ id: runTable.id })
      .from(runTable)
      .where(eq(runTable.shortcode, runShortcode));
    const runId = runRow!.id;

    await proposePhotoGroups(
      ctx.db,
      buildCrudServices,
      {
        runId: runShortcode,
        groups: [
          {
            groupKey: "shell-dryrun",
            images: [{ id: imageShortcode, purpose: "item" }],
            product: {
              kind: "create",
              create: {
                name: "Synthetic Alpine Lab Shell",
                brandId: parseShortcodeFor("vendor", brand.shortcode),
                model: "AL-900",
                color: "Cobalt",
                size: "L",
                sizeSystem: "Alpha",
                fit: "Regular",
              },
            },
            review: {
              observedName: "Synthetic Alpine Lab Shell",
              unresolvedReason: null,
              stockIntent: "evidence",
            },
          },
        ],
      },
      "external_agent",
    );

    const productMatch = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Alpine Lab Shell",
      brandId: brand.id,
      model: "AL-900",
      color: "Cobalt",
      size: "L",
    });

    // 1. Dry run must not issue FOR UPDATE outside a transaction.
    const rawDb = getDb(ctx.db);
    const origExecute = rawDb.execute.bind(rawDb);
    const forUpdateQueries: string[] = [];
    rawDb.execute = ((query: Parameters<typeof rawDb.execute>[0]) => {
      const rendered = String(
        (query as { queryChunks?: unknown[] })?.queryChunks
          ?.map((chunk) =>
            typeof chunk === "object" && chunk !== null && "value" in chunk
              ? String(chunk.value)
              : "",
          )
          .join("") ?? "",
      );
      if (/\bFOR\s+UPDATE\b/iu.test(rendered)) {
        forUpdateQueries.push(rendered);
      }
      return origExecute(query);
    }) as typeof rawDb.execute;

    try {
      const dry = await convergeOpenPhotoProposalsForProducts(ctx.db, {
        productIds: [productMatch.id],
        dryRun: true,
      });
      expect(dry).toMatchObject({ preBound: 1, restaged: 0, skipped: 0 });
      expect(forUpdateQueries).toEqual([]);
    } finally {
      rawDb.execute = origExecute;
    }

    // 2. If a new photo is added to the Run and referenced in candidateScopeImageIds
    //    with a veto between loadRunContexts and convergeRow, convergeRow refreshes
    //    imageIdByCode under the Run lock and honors that veto.
    const lateImage = await createImageFixture(
      ctx.db,
      `synthetic-late-veto-${crypto.randomUUID()}`,
    );
    const lateImageId = parseEntityId("image", lateImage.id);
    const lateImageCode = parseShortcodeFor("image", lateImage.shortcode);

    // Inject the late image + candidateScopeImageIds + veto right as convergeRow
    // starts its transaction (after loadRunContexts already finished).
    const origTransaction = rawDb.transaction.bind(rawDb);
    let injected = false;
    rawDb.transaction = (async (
      ...args: Parameters<typeof rawDb.transaction>
    ) => {
      if (!injected) {
        injected = true;
        await rawDb.insert(photoRunImage).values({
          runId,
          workKey: lateImage.id,
          imageId: lateImageId,
          position: 1,
          state: "pending",
          targetFingerprint: `synthetic-late-fp-${crypto.randomUUID()}`,
        });
        const [existingProposal] = await rawDb
          .select()
          .from(photoGroupProposal)
          .where(eq(photoGroupProposal.runId, runId));
        const review = {
          ...existingProposal!.review!,
          candidateScopeImageIds: [imageShortcode, lateImageCode],
        };
        await rawDb
          .update(photoGroupProposal)
          .set({ review })
          .where(eq(photoGroupProposal.id, existingProposal!.id));
        await appendDecisions(ctx.db, ctx.actor, [
          {
            channel: "veto",
            kind: "veto",
            subject: `photo-candidate/${runId}/${lateImageId}`,
            field: "product",
            value: productMatch.id,
          },
        ]);
      }
      return origTransaction(...args);
    }) as typeof rawDb.transaction;

    try {
      const outcome = await convergeOpenPhotoProposalsForProducts(ctx.db, {
        productIds: [productMatch.id],
      });
      expect(outcome).toMatchObject({ preBound: 0, restaged: 0, skipped: 1 });
    } finally {
      rawDb.transaction = origTransaction;
    }

    const after = await listPhotoGroupProposals(ctx.db, runShortcode);
    expect(after.proposals[0]!.product.kind).toBe("create");
  });
});
