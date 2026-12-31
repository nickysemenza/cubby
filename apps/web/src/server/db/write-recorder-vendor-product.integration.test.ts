import { entitySchema } from "@cubby/schemas/entity";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq, isNull, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { insertSettlementTransaction } from "tooling/test/settlement-fixtures";
import { TEST_ACTOR, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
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
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import {
  mergeVendors,
  previewVendorMerge,
  updateVendor,
} from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  dataExceptionRecord,
  entityExternalId,
  externalSource,
  photoGroupProposal,
  photoRunImage,
  productUnitMappings,
  runStep,
  searchDocument,
  sourceOrderObservation,
} from "~/server/db/schema";
import {
  decision,
  decisionCurrentState,
} from "~/server/db/tables/field-provenance";
import {
  runLatestUndoableMerge,
  runUndoMerge,
} from "~/server/generic/merge/operations/merge-undo.server";
import {
  runWiredMergeAndUndo,
  snapshotAllPublicTables,
  diffDatabaseSnapshots,
} from "~/server/generic/merge/operations/write-recorder-oracle.fixtures";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  createProductFixture,
  insertEntityAttachments,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

describe("write recorder: wired vendor and product merges", () => {
  const ctx = withTestDb();

  it("restores vendor merge with aliases, senders, brand repoint, shipment carrier, data exception, and exact entity counts", async () => {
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

    const report = await runWiredMergeAndUndo(
      ctx.db,
      { survivorCode: keeper.output.id, actor: ctx.actor },
      () =>
        mergeVendors(
          ctx.db,
          { keepId: keeper.output.id, mergeIds: [loser.output.id] },
          ctx.actor,
        ),
    );

    expect(report.diff.unexplained).toEqual([]);
    expect(report.entityKindCountDiff).toEqual({});
  });

  it("restores vendor merge that folds same-order Purchases, VendorAccounts, and rekeys Decision, SourceOrderObservation, Run.input, and RunStep.cursor", async () => {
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
    await createRepoEntity(ctx, "purchase", {
      vendorId: loser.output.id,
      date: "2026-09-05",
      orderId: "ORD-LOSER-ONLY",
      statedTotal: 12,
    });
    await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: loser.entityId,
      ledgerPartyId: world.party.id,
    });

    // Seed rekeyed Decision, SourceOrderObservation.factKeys, and an active
    // sweep Run + RunStep.cursor referencing loser's order key so
    // `rekeyMergedVendorOrders` rewrites all four!
    const oldOrderKey = `order:vendor:${loser.entityId}:ORD-LOSER-ONLY`;
    const rekeyDecisionId = crypto.randomUUID();
    await getDb(ctx.db)
      .insert(decision)
      .values({
        id: rekeyDecisionId,
        subject: `purchaseEvent:${oldOrderKey}`,
        channel: "assignment",
        slot: "rekey-field",
        field: "rekey-field",
        kind: "set",
        value: { ref: oldOrderKey },
        actorKind: "member",
      });
    await getDb(ctx.db)
      .insert(sourceOrderObservation)
      .values({
        orderKey: oldOrderKey,
        orderScopeKey: oldOrderKey,
        sourceKind: "email",
        sourceExternalKey: "synthetic:rekey-obs",
        vendorId: loser.entityId,
        checksum: "a".repeat(64),
        extraction: {
          status: "ready",
        } as typeof sourceOrderObservation.$inferInsert.extraction,
        productBindings: [],
        contentFingerprint: "b".repeat(64),
        factKeys: [oldOrderKey],
      });
    const sweepRun = await insertWithShortcode(ctx.db, "run", {
      purpose: "sweep",
      status: "running",
      actorUserId: ctx.actor.userId,
      actorEmail: "synthetic@example.test",
      actorName: "Synthetic Sweep",
      trigger: "manual",
      input: {
        kind: "sweep",
        families: [
          {
            family: "reconciliation",
            scope: {
              scopes: [{ kind: "purchaseEvent", key: oldOrderKey }],
            },
          },
        ],
      },
    });
    await getDb(ctx.db)
      .insert(runStep)
      .values({
        runId: sweepRun.id,
        key: "reconcile_records",
        label: "Reconcile records",
        position: 0,
        state: "running",
        cursor: { visited: [oldOrderKey], index: 1 },
      });

    await reconcileEmail(ctx.db, mail.emailId);
    const preview = await previewVendorMerge(ctx.db, {
      keepId: keeper.output.id,
      mergeIds: [loser.output.id],
    });
    expect(preview.orderChoices.length).toBeGreaterThanOrEqual(1);

    const report = await runWiredMergeAndUndo(
      ctx.db,
      { survivorCode: keeper.output.id, actor: ctx.actor },
      () =>
        mergeVendors(
          ctx.db,
          {
            keepId: keeper.output.id,
            mergeIds: [loser.output.id],
            orderChoices: preview.orderChoices.map(
              ({ survivor, absorbed }) => ({
                survivor,
                absorbed,
                choice: "same" as const,
              }),
            ),
          },
          ctx.actor,
        ),
    );

    expect(report.mergeResult.mergeSummary.purchasesFolded).toBe(1);
    expect(report.mergeResult.mergeSummary.purchasesRepointed).toBe(1);
    expect(report.undoResult.restoredDecisions).toBeGreaterThanOrEqual(1);
    expect(report.diff.unexplained).toEqual([]);
    expect(report.entityKindCountDiff).toEqual({});

    // Verify rekeyed Decision, DecisionCurrentState, SourceOrderObservation,
    // Run.input, and RunStep.cursor all returned to loser's original order key!
    const [restoredDecision] = await getDb(ctx.db)
      .select({ subject: decision.subject, value: decision.value })
      .from(decision)
      .where(eq(decision.id, rekeyDecisionId));
    expect(restoredDecision?.subject).toBe(`purchaseEvent:${oldOrderKey}`);
    expect(restoredDecision?.value).toEqual({ ref: oldOrderKey });

    const [restoredCurrentState] = await getDb(ctx.db)
      .select({ decisionId: decisionCurrentState.decisionId })
      .from(decisionCurrentState)
      .where(
        and(
          eq(decisionCurrentState.subject, `purchaseEvent:${oldOrderKey}`),
          eq(decisionCurrentState.channel, "assignment"),
          eq(decisionCurrentState.slot, "rekey-field"),
        ),
      );
    expect(restoredCurrentState?.decisionId).toBe(rekeyDecisionId);

    const [restoredStep] = await getDb(ctx.db)
      .select({ cursor: runStep.cursor })
      .from(runStep)
      .where(
        and(
          eq(runStep.runId, sweepRun.id),
          eq(runStep.key, "reconcile_records"),
        ),
      );
    expect(restoredStep?.cursor).toEqual({ visited: [oldOrderKey], index: 1 });
  });

  it("refuses vendor merge undo with a clear RunStep reason when an active rekeyed sweep has advanced", async () => {
    const keeper = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Sweep Keeper",
    });
    const loser = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Sweep Loser",
    });
    const oldOrderKey = `order:vendor:${loser.entityId}:ORD-SWEEP-9`;
    await getDb(ctx.db)
      .insert(decision)
      .values({
        subject: `purchaseEvent:${oldOrderKey}`,
        channel: "assignment",
        slot: "sweep-rekey-field",
        field: "sweep-rekey-field",
        kind: "set",
        value: { ref: oldOrderKey },
        actorKind: "member",
      });
    const sweepRun = await insertWithShortcode(ctx.db, "run", {
      purpose: "sweep",
      status: "running",
      actorUserId: ctx.actor.userId,
      actorEmail: "synthetic@example.test",
      actorName: "Synthetic Active Sweep",
      trigger: "manual",
      input: {
        kind: "sweep",
        families: [
          {
            family: "reconciliation",
            scope: {
              scopes: [{ kind: "purchaseEvent", key: oldOrderKey }],
            },
          },
        ],
      },
    });
    const [stepRow] = await getDb(ctx.db)
      .insert(runStep)
      .values({
        runId: sweepRun.id,
        key: "reconcile_records",
        label: "Reconcile records",
        position: 0,
        state: "running",
        cursor: { visited: [oldOrderKey], index: 1 },
      })
      .returning({ id: runStep.id });

    await mergeVendors(
      ctx.db,
      { keepId: keeper.output.id, mergeIds: [loser.output.id] },
      ctx.actor,
    );

    // Simulate the running sweep advancing its cursor after the vendor merge.
    await getDb(ctx.db)
      .update(runStep)
      .set({ cursor: { visited: [oldOrderKey, "order:next"], index: 2 } })
      .where(eq(runStep.id, stepRow!.id));

    const inspection = await runLatestUndoableMerge(ctx.db, {
      id: keeper.output.id,
    });
    expect(inspection.status).toBe("blocked");
    if (inspection.status !== "blocked") throw new Error("Expected blocked");
    expect(
      inspection.changedRecords.some((r) => r.tableName === "RunStep"),
    ).toBe(true);
    const refused = await runUndoMerge(
      ctx.db,
      { id: keeper.output.id, receiptId: inspection.receiptId },
      ctx.actor,
    );
    expect(refused.status).toBe("refused");
    if (refused.status !== "refused") throw new Error("Expected refused");
    expect(refused.changedRecords.some((r) => r.tableName === "RunStep")).toBe(
      true,
    );
  });

  it("restores product merge with external IDs, inventory, private shelf care, attachments, links, unit mappings, kits, and open PhotoGroupProposal convergence", async () => {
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

    await getDb(ctx.db)
      .insert(externalSource)
      .values([
        { slug: "homedepot", label: "Home Depot" },
        { slug: "amazon", label: "Amazon" },
        { slug: "gtin", label: "GTIN" },
      ])
      .onConflictDoNothing();

    // Seed GTIN on loser so merging moves it onto keeper and triggers
    // in-transaction PhotoGroupProposal convergence!
    await getDb(ctx.db)
      .insert(entityExternalId)
      .values([
        {
          entityKind: "product",
          entityId: keeper.id,
          source: "homedepot",
          kind: "retailer_sku",
          externalId: "HD-KEEP-1",
          isPrimary: true,
        },
        {
          entityKind: "product",
          entityId: loser.id,
          source: "homedepot",
          kind: "retailer_sku",
          externalId: "HD-LOSE-1",
          isPrimary: true,
        },
        {
          entityKind: "product",
          entityId: loser.id,
          source: "amazon",
          kind: "asin",
          externalId: "B0SYNLOSE01",
          isPrimary: true,
        },
        {
          entityKind: "product",
          entityId: loser.id,
          source: "gtin",
          kind: "gtin_14",
          externalId: "00012345678905",
          isPrimary: true,
        },
      ]);

    // Seed LedgerParty before creating the photo_inventory Run (Run_import_party_check).
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Shelf Owner",
      kind: "member",
      userId: ctx.actor.userId,
    });

    // Open photo_inventory Run + PhotoGroupProposal matching that GTIN:
    // proves photo-proposal convergence now runs INSIDE the merge tx and undoes cleanly!
    const photoRunId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "photo_inventory",
      trigger: "manual",
      status: "running",
    });
    const runImg = await insertWithShortcode(ctx.db, "image", {
      key: "synthetic/photo-run-gtin.jpg",
      filename: "photo-run-gtin.jpg",
      contentType: "image/jpeg",
      size: 180,
      status: "UPLOADED",
    });
    await getDb(ctx.db).insert(photoRunImage).values({
      runId: photoRunId,
      imageId: runImg.id,
      position: 0,
      targetFingerprint: "synthetic-fp-1",
    });
    const [proposal] = await getDb(ctx.db)
      .insert(photoGroupProposal)
      .values({
        runId: photoRunId,
        groupKey: "gtin-match",
        state: "proposed",
        productKind: "create",
        productCreate: {
          name: "Synthetic Photo Item",
          externalIds: [
            {
              source: "gtin",
              kind: "gtin_14",
              externalId: "00012345678905",
            },
          ],
        } as typeof photoGroupProposal.$inferInsert.productCreate,
        images: [{ imageId: runImg.id, purpose: "item" }],
      })
      .returning({ id: photoGroupProposal.id });

    // Colliding + unique InventoryEntry + private shelf care
    await insertInventoryEntry(
      ctx.db,
      {
        productId: keeper.id,
        locationId: locId,
        amount: { value: 2, unit: "each" },
        ownershipMode: "explicit",
        ownerLedgerPartyId: party.id,
      },
      TEST_ACTOR,
    );
    const loserInv = await insertInventoryEntry(
      ctx.db,
      {
        productId: loser.id,
        locationId: locId,
        amount: { value: 3, unit: "each" },
        ownershipMode: "explicit",
        ownerLedgerPartyId: party.id,
      },
      TEST_ACTOR,
    );
    const v1 = (await loadInventoryShelfVersions(ctx.db, [loserInv.id])).get(
      loserInv.id,
    )!;
    const tag = "synthetic-care-tag";
    await editInventoryShelf(ctx.db, ctx.actor, {
      inventoryId: parseShortcodeFor("inventory", loserInv.shortcode),
      version: v1,
      requestId: crypto.randomUUID(),
      change: { kind: "tags", groups: [{ tags: [tag], quantity: 1 }] },
    });
    const v2 = (await loadInventoryShelfVersions(ctx.db, [loserInv.id])).get(
      loserInv.id,
    )!;
    await editInventoryShelf(ctx.db, ctx.actor, {
      inventoryId: parseShortcodeFor("inventory", loserInv.shortcode),
      version: v2,
      requestId: crypto.randomUUID(),
      change: { kind: "reminder", tag, dueDate: "2030-01-02" },
    });
    await createInventoryEntry(
      ctx.db,
      {
        productId: loser.id,
        locationId: loc2Id,
        amount: { value: 1, unit: "each" },
      },
      TEST_ACTOR,
    );

    const keepImg = await insertWithShortcode(ctx.db, "image", {
      key: "synthetic/keep.png",
      filename: "keep.png",
      contentType: "image/png",
      size: 100,
      status: "UPLOADED",
    });
    const loserImg = await insertWithShortcode(ctx.db, "image", {
      key: "synthetic/loser.png",
      filename: "loser.png",
      contentType: "image/png",
      size: 110,
      status: "UPLOADED",
    });
    await insertEntityAttachments(ctx.db, [
      { entityId: keeper.id, imageId: keepImg.id, sortOrder: 0 },
      { entityId: loser.id, imageId: loserImg.id, sortOrder: 1 },
    ]);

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

    await attachProductComponents(
      ctx.db,
      loser.id,
      [{ productId: part.id, quantity: 2 }],
      TEST_ACTOR,
    );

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

    const before = await snapshotAllPublicTables(ctx.db);
    const merged = await mergeProducts(
      ctx.db,
      { keepId: keeper.shortcode, mergeIds: [loser.shortcode] },
      TEST_ACTOR,
    );
    expect(merged.inventoryMerged).toBe(1);
    expect(merged.inventoryMoved).toBe(1);

    // Verify open PhotoGroupProposal was pre-bound to keeper INSIDE the merge tx!
    const [afterMergeProposal] = await getDb(ctx.db)
      .select({
        productKind: photoGroupProposal.productKind,
        productId: photoGroupProposal.productId,
      })
      .from(photoGroupProposal)
      .where(eq(photoGroupProposal.id, proposal!.id));
    expect(afterMergeProposal?.productKind).toBe("existing");
    expect(afterMergeProposal?.productId).toBe(keeper.id);

    const inspection = await runLatestUndoableMerge(ctx.db, {
      id: keeper.shortcode,
    });
    expect(inspection.status).toBe("undoable");
    const undoOut = await runUndoMerge(
      ctx.db,
      {
        id: keeper.shortcode,
        receiptId: inspection.status === "undoable" ? inspection.receiptId : "",
      },
      TEST_ACTOR,
    );
    expect(undoOut.status).toBe("undone");

    const after = await snapshotAllPublicTables(ctx.db);
    const diff = diffDatabaseSnapshots(before, after);
    expect(diff.unexplained).toEqual([]);

    // Verify PhotoGroupProposal reverted to its pre-merge `create` state!
    const [afterUndoProposal] = await getDb(ctx.db)
      .select({
        productKind: photoGroupProposal.productKind,
        productId: photoGroupProposal.productId,
      })
      .from(photoGroupProposal)
      .where(eq(photoGroupProposal.id, proposal!.id));
    expect(afterUndoProposal?.productKind).toBe("create");
    expect(afterUndoProposal?.productId).toBeNull();
  });

  it("revives soft-deleted SearchDocument and stamps a fresh monotonic catalogRevision on Entity restore", async () => {
    const keeper = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Search Keeper",
    });
    const loser = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Search Loser",
    });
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

    await mergeVendors(
      ctx.db,
      { keepId: keeper.output.id, mergeIds: [loser.output.id] },
      ctx.actor,
    );
    const [afterMergeDoc] = await getDb(ctx.db)
      .select({
        deletedAt: searchDocument.deletedAt,
        catalogRevision: searchDocument.catalogRevision,
      })
      .from(searchDocument)
      .where(eq(searchDocument.entityId, loser.entityId));
    expect(afterMergeDoc?.deletedAt).toBeInstanceOf(Date);

    const inspection = await runLatestUndoableMerge(ctx.db, {
      id: keeper.output.id,
    });
    expect(inspection.status).toBe("undoable");
    const undone = await runUndoMerge(
      ctx.db,
      {
        id: keeper.output.id,
        receiptId: inspection.status === "undoable" ? inspection.receiptId : "",
      },
      ctx.actor,
    );
    expect(undone.status).toBe("undone");

    const [afterUndoDoc] = await getDb(ctx.db)
      .select({
        deletedAt: searchDocument.deletedAt,
        catalogRevision: searchDocument.catalogRevision,
      })
      .from(searchDocument)
      .where(
        and(
          eq(searchDocument.entityId, loser.entityId),
          isNull(searchDocument.deletedAt),
        ),
      );

    expect(afterUndoDoc).toBeDefined();
    expect(afterUndoDoc?.deletedAt).toBeNull();
    expect(Number(afterUndoDoc?.catalogRevision)).toBeGreaterThan(
      Number(afterMergeDoc?.catalogRevision),
    );
    // Entity live count delta balanced back to original count.
    const { rows } = await getDb(ctx.db).execute<{ n: string }>(sql`
      SELECT sum(delta)::text AS n
      FROM "EntityKindCountDelta"
      WHERE kind = ${entitySchema.enum.vendor}
    `);
    expect(Number(rows[0]?.n)).toBeGreaterThanOrEqual(2);
  });
});
