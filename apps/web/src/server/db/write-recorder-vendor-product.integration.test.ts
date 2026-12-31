import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { insertSettlementTransaction } from "tooling/test/settlement-fixtures";
import { TEST_ACTOR, withTestDb } from "tooling/test/test-setup";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  createInventoryEntry,
  insertInventoryEntry,
} from "~/domains/inventory/server/repo/crud";
import { editInventoryShelf } from "~/domains/inventory/server/repo/inventory-shelf-write";
import { loadInventoryShelfVersions } from "~/domains/inventory/server/repo/inventory-shelf-write-state";
import { createLocation } from "~/domains/location/server/repo/crud";
import { recordPrice } from "~/domains/price/server/repo/price";
import { mergeProducts } from "~/domains/product/server/repo/merge";
import { attachProductComponents } from "~/domains/product/server/repo/product-components";
import {
  mailSource,
  memberImport,
  memberImportWorld,
  retainedMailFixture,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import {
  mergeVendors,
  previewVendorMerge,
  updateVendor,
} from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import {
  getDb,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import {
  dataExceptionRecord,
  entityAttachment,
  entityExternalId,
  externalSource,
  productUnitMappings,
  searchDocument,
  vendor,
} from "~/server/db/schema";
import {
  undoWriteReceipt,
  withWriteReceipt,
  WriteReceiptUndoConflictError,
} from "~/server/db/write-recorder";
import {
  installWriteRecorder,
  runRecordedMergeAndUndo,
} from "~/server/db/write-recorder-oracle.test-helper";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  createProductFixture,
  insertEntityAttachments,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

describe("write recorder spike: vendor and product merges", () => {
  const ctx = withTestDb();

  beforeEach(async () => {
    await installWriteRecorder(ctx.db);
  });

  it("restores vendor merge with aliases, senders, brand repoint, shipment carrier, and data exception", async () => {
    const keeper = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Hardware Keeper",
    });
    const loser = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Hardware Loser",
      website: "https://synthetic-loser.example",
    });
    await updateVendor(
      ctx.db,
      loser.output.id,
      {
        orderEmailSenders: ["orders@synthetic-loser.example"],
        browserDomains: ["synthetic-loser.example"],
      },
      ctx.actor,
    );
    await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic branded bolt",
        brandId: loser.output.id,
        categoryId: null,
      }),
      TEST_ACTOR,
    );
    await createRepoEntity(ctx, "purchase", {
      vendorId: loser.output.id,
      date: "2026-08-01",
      orderId: "SYN-V-100",
    });
    await insertWithShortcode(ctx.db, "shipment", {
      name: "Synthetic parcel",
      carrierId: loser.entityId,
    });
    await getDb(ctx.db).insert(dataExceptionRecord).values({
      entityKind: "vendor",
      entityId: loser.entityId,
      check: "missing_website",
      reason: "not_applicable",
      note: "Synthetic waiver",
    });

    const report = await runRecordedMergeAndUndo(ctx.db, (txDb) =>
      mergeVendors(
        txDb,
        { keepId: keeper.output.id, mergeIds: [loser.output.id] },
        ctx.actor,
      ),
    );

    console.log(
      "[SPIKE:vendor-repoint]",
      JSON.stringify({
        tablesRecorded: report.receiptStats.tablesRecorded,
        rawEntries: report.receiptStats.rawEntryCount,
        payloadBytes: report.receiptStats.payloadBytes,
        undo: report.undoResult,
        unexplained: report.diff.unexplained.map((d) => d.tableName),
        explained: report.diff.explained.map((d) => ({
          table: d.tableName,
          class: d.classification,
          added: d.addedCount,
          removed: d.removedCount,
        })),
        entityKindCountDiff: report.entityKindCountDiff,
      }),
    );

    expect(report.diff.unexplained).toEqual([]);
    // Documented finding: app-owned EntityKindCountDelta is NOT rolled back by raw SQL
    // (3 vendors before = Generic/Unbranded + keeper + loser; after raw-SQL undo it reads 2).
    expect(report.entityKindCountDiff.vendor).toEqual({
      before: 3,
      after: 2,
    });
  });

  it("restores vendor merge that folds duplicate same-order Purchases, VendorAccounts, and rekeys orders", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const keeper = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Store A",
    });
    const loser = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Store B",
      website: "https://store-b.example",
    });
    const account = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: world.party.id,
      cardNumbers: [],
      sourceAliases: [],
      notes: null,
    });
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: world.party.id,
      messageId: "synthetic-vendor-fold-mail",
      threadId: "synthetic-vendor-fold-thread",
      checksum: "1".repeat(64),
      receivedAt: new Date("2026-09-01T12:00:00Z"),
    });
    // Seed keeper Purchase via memberImport so SourceOrderObservation + ImportSourceOrder exist (tests rekeyMergedVendorOrders!).
    await memberImport(ctx.db, ctx.actor, {
      key: "vendor-fold-order",
      defaultTrade: "other",
      orders: [
        {
          stableOrderId: "ORD-SHARED-1",
          vendorId: keeper.output.id,
          source: mailSource(mail),
          extraction: {
            status: "ready",
            candidate: {
              orderId: "ORD-SHARED-1",
              orderedAt: "2026-09-01T12:00:00Z",
              merchant: "Synthetic Store A",
              currency: "USD",
              printedGrandTotal: 40,
              lines: [
                {
                  title: "Synthetic item one",
                  amount: 15,
                  quantity: 1,
                  lineKind: "principal",
                },
                {
                  title: "Synthetic item two",
                  amount: 25,
                  quantity: 1,
                  lineKind: "principal",
                },
              ],
              payments: [],
              allShipmentsDelivered: true,
            },
          },
        },
      ],
    });
    // Seed duplicate bank-lump Purchase on loser with same orderId + settlement transaction + VendorAccount.
    const loserPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: loser.output.id,
      date: "2026-09-01",
      orderId: "ORD-SHARED-1",
      statedTotal: 40,
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: loserPurchase.output.id,
      name: "Synthetic lump",
      cost: 40,
      date: "2026-09-01",
      trade: "other",
      lineKind: "principal",
      lineBasis: "allocation",
    });
    await insertSettlementTransaction(ctx.db, {
      accountId: account.id,
      purchaseId: loserPurchase.entityId,
      kind: "purchase",
      status: "posted",
      amount: 40,
      transactionDate: "2026-09-01",
    });
    // Distinct order on loser to test rekey + repoint alongside fold.
    await createRepoEntity(ctx, "purchase", {
      vendorId: loser.output.id,
      date: "2026-09-05",
      orderId: "ORD-LOSER-ONLY",
      statedTotal: 12,
    });
    // Colliding VendorAccount on loser (memberImport already created keeper's VendorAccount for world.party).
    await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: loser.entityId,
      ledgerPartyId: world.party.id,
    });
    // Also attach images to loser purchase.
    const img = await insertWithShortcode(ctx.db, "image", {
      key: "synthetic/vendor-fold-receipt.png",
      filename: "vendor-fold-receipt.png",
      contentType: "image/png",
      size: 100,
      status: "UPLOADED",
    });
    await getDb(ctx.db).insert(entityAttachment).values({
      entityKind: "purchase",
      entityId: loserPurchase.entityId,
      imageId: img.id,
      sortOrder: 0,
    });

    const preview = await previewVendorMerge(ctx.db, {
      keepId: keeper.output.id,
      mergeIds: [loser.output.id],
    });
    expect(preview.orderChoices.length).toBeGreaterThanOrEqual(1);

    const report = await runRecordedMergeAndUndo(ctx.db, (txDb) =>
      mergeVendors(
        txDb,
        {
          keepId: keeper.output.id,
          mergeIds: [loser.output.id],
          orderChoices: preview.orderChoices.map(({ survivor, absorbed }) => ({
            survivor,
            absorbed,
            choice: "same" as const,
          })),
        },
        ctx.actor,
      ),
    );

    console.log(
      "[SPIKE:vendor-fold-rekey]",
      JSON.stringify({
        mergeSummary: report.mergeResult.mergeSummary,
        tablesRecorded: report.receiptStats.tablesRecorded,
        rawEntries: report.receiptStats.rawEntryCount,
        payloadBytes: report.receiptStats.payloadBytes,
        undo: report.undoResult,
        unexplained: report.diff.unexplained.map((d) => d.tableName),
        explained: report.diff.explained.map((d) => ({
          table: d.tableName,
          class: d.classification,
          added: d.addedCount,
          removed: d.removedCount,
        })),
        entityKindCountDiff: report.entityKindCountDiff,
      }),
    );

    expect(report.mergeResult.mergeSummary.purchasesFolded).toBe(1);
    expect(report.mergeResult.mergeSummary.purchasesRepointed).toBe(1);
    expect(report.diff.unexplained).toEqual([]);
  });

  it("restores product merge with colliding external IDs, inventory stock, attachments, links, unit mappings, and kits", async () => {
    const seedProduct = async (
      name: string,
      extra: Partial<Parameters<typeof makeProductInput>[0]> = {},
    ) => {
      const created = await createProductFixture(
        ctx.db,
        makeProductInput({ name, categoryId: null, ...extra }),
        TEST_ACTOR,
      );
      const id = await resolveLiveShortcode(ctx.db, created.id, "product");
      if (!id) throw new Error(`Missing product ${created.id}`);
      return { shortcode: created.id, id: parseEntityId("product", id) };
    };

    const keeper = await seedProduct("Synthetic Keeper Gadget");
    const loser = await seedProduct("Synthetic Loser Gadget", {
      notes: "Loser note",
      tags: ["synthetic-tag"],
    });
    const part = await seedProduct("Synthetic Part");
    const loc = await createLocation(
      ctx.db,
      makeLocationInput({ name: "Synthetic Pantry" }),
      TEST_ACTOR,
    );
    const locId = parseEntityId(
      "location",
      (await resolveLiveShortcode(ctx.db, loc.id, "location"))!,
    );
    const loc2 = await createLocation(
      ctx.db,
      makeLocationInput({ name: "Synthetic Garage" }),
      TEST_ACTOR,
    );
    const loc2Id = parseEntityId(
      "location",
      (await resolveLiveShortcode(ctx.db, loc2.id, "location"))!,
    );

    // Seed ExternalSource rows required by EntityExternalId FK
    await getDb(ctx.db)
      .insert(externalSource)
      .values([
        { slug: "homedepot", label: "Home Depot" },
        { slug: "amazon", label: "Amazon" },
      ])
      .onConflictDoNothing();

    // Colliding EntityExternalId (same source+kind -> loser demoted) + unique one (moved)
    await getDb(ctx.db)
      .insert(entityExternalId)
      .values([
        {
          entityKind: "product",
          entityId: keeper.id,
          source: "homedepot",
          kind: "retailer_sku",
          externalId: "HD-KEEPER",
          isPrimary: true,
        },
        {
          entityKind: "product",
          entityId: loser.id,
          source: "homedepot",
          kind: "retailer_sku",
          externalId: "HD-LOSER",
          isPrimary: true,
        },
        {
          entityKind: "product",
          entityId: loser.id,
          source: "amazon",
          kind: "asin",
          externalId: "B0SYNTH123",
          isPrimary: true,
        },
      ]);

    // Colliding InventoryEntry at loc + non-colliding at loc2 + shelf care + tag task
    const owner = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Stock Owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    await insertInventoryEntry(
      ctx.db,
      {
        productId: keeper.id,
        locationId: locId,
        amount: { value: 2, unit: "each" },
        ownershipMode: "explicit",
        ownerLedgerPartyId: owner.id,
      },
      TEST_ACTOR,
    );
    const lStock = await insertInventoryEntry(
      ctx.db,
      {
        productId: loser.id,
        locationId: locId,
        amount: { value: 3, unit: "each" },
        ownershipMode: "explicit",
        ownerLedgerPartyId: owner.id,
      },
      TEST_ACTOR,
    );
    await createInventoryEntry(
      ctx.db,
      {
        productId: loser.id,
        locationId: loc2Id,
        amount: { value: 1, unit: "each" },
      },
      TEST_ACTOR,
    );
    const tag = "Needs service";
    const v1 = (await loadInventoryShelfVersions(ctx.db, [lStock.id])).get(
      lStock.id,
    )!;
    await editInventoryShelf(ctx.db, TEST_ACTOR, {
      inventoryId: parseShortcodeFor("inventory", lStock.shortcode),
      version: v1,
      requestId: crypto.randomUUID(),
      change: { kind: "tags", groups: [{ tags: [tag], quantity: 1 }] },
    });
    const v2 = (await loadInventoryShelfVersions(ctx.db, [lStock.id])).get(
      lStock.id,
    )!;
    await editInventoryShelf(ctx.db, TEST_ACTOR, {
      inventoryId: parseShortcodeFor("inventory", lStock.shortcode),
      version: v2,
      requestId: crypto.randomUUID(),
      change: { kind: "reminder", tag, dueDate: "2030-01-02" },
    });
    await createRepoEntity(ctx, "task", {
      name: "Synthetic restock",
      trade: "other",
      subjectProductId: loser.shortcode,
    });

    // Colliding + non-colliding EntityAttachments
    const sharedImg = await insertWithShortcode(ctx.db, "image", {
      key: "synthetic/shared-prod.png",
      filename: "shared-prod.png",
      contentType: "image/png",
      size: 100,
      status: "UPLOADED",
    });
    const loserImg = await insertWithShortcode(ctx.db, "image", {
      key: "synthetic/loser-prod.png",
      filename: "loser-prod.png",
      contentType: "image/png",
      size: 100,
      status: "UPLOADED",
    });
    await insertEntityAttachments(ctx.db, [
      {
        entityId: keeper.id,
        imageId: sharedImg.id,
        sortOrder: 0,
      },
      {
        entityId: loser.id,
        imageId: sharedImg.id,
        sortOrder: 0,
      },
      {
        entityId: loser.id,
        imageId: loserImg.id,
        sortOrder: 1,
      },
    ]);

    // ProductUnitMapping (colliding + unique)
    await getDb(ctx.db)
      .insert(productUnitMappings)
      .values([
        {
          productId: keeper.id,
          aValue: 1,
          aUnit: "box",
          bValue: 12,
          bUnit: "each",
        },
        {
          productId: loser.id,
          aValue: 1,
          aUnit: "box",
          bValue: 12,
          bUnit: "each",
        },
        {
          productId: loser.id,
          aValue: 1,
          aUnit: "case",
          bValue: 48,
          bUnit: "each",
        },
      ]);

    // Kit component link
    await attachProductComponents(
      ctx.db,
      loser.id,
      [{ productId: part.id, quantity: 2 }],
      TEST_ACTOR,
    );

    // Expense + Price + DataException on loser
    const vendorRow = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Supplier",
    });
    await createRepoEntity(ctx, "expense", {
      name: "Synthetic product expense",
      date: "2026-08-15",
      trade: "other",
      cost: 19.99,
      productId: loser.shortcode,
      productQuantity: 1,
    });
    await recordPrice(
      ctx.db,
      {
        productId: loser.shortcode,
        vendorId: vendorRow.output.id,
        price: 19.99,
        amount: { value: 1, unit: "each" },
        seenOn: "2026-08-15",
        estimated: false,
        sourceUrl: null,
      },
      TEST_ACTOR,
    );
    await getDb(ctx.db).insert(dataExceptionRecord).values({
      entityKind: "product",
      entityId: loser.id,
      check: "missing_image",
      reason: "not_applicable",
      note: "Synthetic product waiver",
    });

    const report = await runRecordedMergeAndUndo(ctx.db, (txDb) =>
      mergeProducts(
        txDb,
        { keepId: keeper.shortcode, mergeIds: [loser.shortcode] },
        TEST_ACTOR,
      ),
    );

    console.log(
      "[SPIKE:product-merge]",
      JSON.stringify({
        summary: {
          externalIdsMoved: report.mergeResult.externalIdsMoved,
          externalIdsDemoted: report.mergeResult.externalIdsDemoted.length,
          inventoryMoved: report.mergeResult.inventoryMoved,
          inventoryMerged: report.mergeResult.inventoryMerged,
          expensesMoved: report.mergeResult.expensesMoved,
          unitMappingsMoved: report.mergeResult.unitMappingsMoved,
          unitMappingsDeduped: report.mergeResult.unitMappingsDeduped,
          componentsMoved: report.mergeResult.componentsMoved,
        },
        tablesRecorded: report.receiptStats.tablesRecorded,
        rawEntries: report.receiptStats.rawEntryCount,
        payloadBytes: report.receiptStats.payloadBytes,
        undo: report.undoResult,
        unexplained: report.diff.unexplained.map((d) => d.tableName),
        explained: report.diff.explained.map((d) => ({
          table: d.tableName,
          class: d.classification,
          added: d.addedCount,
          removed: d.removedCount,
        })),
        entityKindCountDiff: report.entityKindCountDiff,
      }),
    );

    expect(report.mergeResult.inventoryMerged).toBe(1);
    expect(report.mergeResult.inventoryMoved).toBe(1);
    expect(report.diff.unexplained).toEqual([]);
  });

  it("refuses undo when a surviving row is edited after merge, and replays idempotently once undone", async () => {
    const keeper = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Conflict Keeper",
    });
    const loser = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Conflict Loser",
    });

    const { receiptId } = await withTransactionDatabase(ctx.db, (txDb) =>
      withWriteReceipt(txDb, () =>
        mergeVendors(
          txDb,
          { keepId: keeper.output.id, mergeIds: [loser.output.id] },
          ctx.actor,
        ),
      ),
    );

    // Edit survivor after merge -> undo MUST refuse!
    await getDb(ctx.db)
      .update(vendor)
      .set({ website: "https://edited-after-merge.example" })
      .where(eq(vendor.id, keeper.entityId));

    await expect(
      withTransaction(ctx.db, (tx) => undoWriteReceipt(tx, receiptId)),
    ).rejects.toThrow(WriteReceiptUndoConflictError);

    // Revert the intervening edit; now undo succeeds, and a second undo is an idempotent no-op.
    await getDb(ctx.db)
      .update(vendor)
      .set({ website: null })
      .where(eq(vendor.id, keeper.entityId));

    const first = await withTransaction(ctx.db, (tx) =>
      undoWriteReceipt(tx, receiptId),
    );
    expect(first.alreadyUndone).toBe(false);
    expect(first.restoredRows).toBeGreaterThan(0);

    const replay = await withTransaction(ctx.db, (tx) =>
      undoWriteReceipt(tx, receiptId),
    );
    expect(replay.alreadyUndone).toBe(true);
    expect(replay.restoredRows).toBe(0);
  });

  it("observes SearchDocument catalogRevision behavior on raw-SQL Entity restore", async () => {
    const keeper = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Search Keeper",
    });
    const loser = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Search Loser",
    });
    // Seed a live SearchDocument for loser so cascadeRemoval soft-deletes it.
    await getDb(ctx.db).insert(searchDocument).values({
      entityKind: "vendor",
      entityId: loser.entityId,
      title: "Synthetic Search Loser",
      subtitle: "",
      typeHint: "vendor",
      aliases: [],
      keywords: [],
      body: "",
      imageText: "",
      normalizedText: "synthetic search loser",
      sourceHash: "synthetic-hash-1",
      facts: [],
    });

    const { receiptId } = await withTransactionDatabase(ctx.db, (txDb) =>
      withWriteReceipt(txDb, () =>
        mergeVendors(
          txDb,
          { keepId: keeper.output.id, mergeIds: [loser.output.id] },
          ctx.actor,
        ),
      ),
    );
    const [afterMergeDoc] = await getDb(ctx.db)
      .select({
        deletedAt: searchDocument.deletedAt,
        catalogRevision: searchDocument.catalogRevision,
      })
      .from(searchDocument)
      .where(eq(searchDocument.entityId, loser.entityId));
    expect(afterMergeDoc?.deletedAt).toBeInstanceOf(Date);

    await withTransaction(ctx.db, (tx) => undoWriteReceipt(tx, receiptId));

    const [afterUndoDoc] = await getDb(ctx.db)
      .select({
        deletedAt: searchDocument.deletedAt,
        catalogRevision: searchDocument.catalogRevision,
      })
      .from(searchDocument)
      .where(eq(searchDocument.entityId, loser.entityId));

    // Because SearchDocument is classified as `derived`, raw-SQL undo leaves it
    // soft-deleted; Entity_stamp_catalog_revision_trigger skips deleted rows.
    expect(afterUndoDoc?.deletedAt).toBeInstanceOf(Date);
    expect(afterUndoDoc?.catalogRevision).toBe(afterMergeDoc?.catalogRevision);
  });
});
