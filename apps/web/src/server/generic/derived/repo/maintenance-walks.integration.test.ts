import { parseEntityId, type RunId } from "@cubby/schemas/identifiers";
import { PDF_CONTENT_TYPE } from "@cubby/schemas/image";
import { runStepDeclaration } from "@cubby/schemas/run-fields";
import type { SearchableEntity } from "@cubby/schemas/search";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { expenseSearch } from "~/domains/expense/server/repo/search-read-expense";
import { financialTransactionSearch } from "~/domains/financial-transaction/server/repo/search-read-financial-transaction";
import { imageSearch } from "~/domains/image/server/repo/search-read-image";
import { inventorySearch } from "~/domains/inventory/server/repo/search-read-inventory";
import {
  maintenanceStepDrivers,
  type MaintenancePorts,
} from "~/domains/maintenance/server/service/maintenance-run";
import { launchMaintenanceRun } from "~/domains/maintenance/server/service/maintenance.service";
import { productSearch } from "~/domains/product/server/repo/search-read-product";
import { purchaseSearch } from "~/domains/purchase/server/repo/search-read-purchase";
import { readRunSteps } from "~/domains/run/server/repo/run-step";
import {
  advanceStepRun,
  type StepPlan,
} from "~/domains/run/server/service/step-run";
import { sourceTransactionRecordSearch } from "~/domains/transaction-import/server/repo/search-read-source-transaction-record";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { requested as requestedRecords } from "~/server/db/helpers/requested";
import {
  aiAnalysis,
  entityIdentity,
  expense,
  externalSource,
  financialAccount,
  financialTransaction,
  image,
  inventoryEntry,
  location,
  product,
  purchase,
  qualitySnapshot,
  run,
  searchDocument,
  vendor,
} from "~/server/db/schema";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { retireStillOrphanedSearchArtifacts } from "~/server/generic/embedding/repo/entity-embedding-cleanup";
import {
  getOrphanedSearchDocumentRefs,
  getSearchDocumentOrphanPage,
  refreshSearchDocument,
} from "~/server/generic/search/repo/search-document";
import {
  captureBackgroundQueue,
  withTestRunExecution,
} from "~/server/testing/background-queue";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import { enumerateOutdatedQuality } from "./rebuild";

describe("maintenance walks", () => {
  const ctx = withTestDb();

  const products = async (count: number) => {
    const ids: string[] = [];
    for (let index = 0; index < count; index++) {
      const created = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: `Synthetic walk item ${index}` }),
        ctx.actor,
      );
      ids.push(created.entityId);
    }
    return ids.toSorted();
  };

  const sourceRecords = async (count: number) => {
    await unwrapDb(ctx.db)
      .insert(externalSource)
      .values({ slug: "monarch", label: "Monarch" })
      .onConflictDoNothing();
    const batch = await insertWithShortcode(ctx.db, "transactionImport", {
      source: "monarch",
      label: "Synthetic Import",
      fingerprint: "synthetic-walk",
    });
    const ids: string[] = [];
    for (let index = 0; index < count; index++) {
      const id = parseEntityId("sourceTransactionRecord", crypto.randomUUID());
      await insertWithShortcode(ctx.db, "sourceTransactionRecord", {
        id,
        eventId: id,
        source: "monarch",
        batchId: batch.id,
        identityScope: "monarch:synthetic",
        identityKind: "provider",
        providerIdentity: `synthetic-${index}`,
        accountDescriptor: "Synthetic card",
        statementDate: "2026-05-04",
        amount: moneyToMinor(12.5),
        providerAmount: moneyToMinor(12.5),
        rawDescription: "Synthetic purchase",
        providerStatus: "posted",
        factFingerprint: `synthetic-fingerprint-${index}`,
      });
      ids.push(id);
    }
    return ids;
  };

  it("visits every search document once and reports only deleted sources", async () => {
    const [deletedProduct, ...liveProducts] = await products(4);
    const [deletedRecord, ...liveRecords] = await sourceRecords(4);
    for (const id of [deletedProduct!, ...liveProducts])
      await refreshSearchDocument(ctx.db, "product", id);
    for (const id of [deletedRecord!, ...liveRecords])
      await refreshSearchDocument(ctx.db, "sourceTransactionRecord", id);
    // Behind the back of every write path, as the walk's own targets were.
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "Product" SET "deletedAt" = now() WHERE id = ${deletedProduct}::uuid`,
    );
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "SourceTransactionRecord" SET "deletedAt" = now() WHERE id = ${deletedRecord}::uuid`,
    );
    const documents = await unwrapDb(ctx.db).execute<{ ref: string }>(sql`
      SELECT "entityKind" || ':' || "entityId" AS ref FROM "SearchDocument"
      WHERE "deletedAt" IS NULL ORDER BY "entityKind", "entityId"`);

    const walk = async (pageSize: number) => {
      const cursors: string[] = [];
      const orphans: string[] = [];
      let scanned = 0;
      let cursor: Parameters<typeof getSearchDocumentOrphanPage>[1];
      do {
        const page = await getSearchDocumentOrphanPage(ctx.db, {
          ...cursor,
          pageSize,
        });
        scanned += page.scannedCount;
        orphans.push(...page.refs.map((ref) => ref.entityId));
        cursor = page.nextCursor ? { cursor: page.nextCursor } : undefined;
        if (page.nextCursor)
          cursors.push(
            `${page.nextCursor.entityKind}:${page.nextCursor.entityId}`,
          );
      } while (cursor);
      return { cursors, orphans: orphans.toSorted(), scanned };
    };

    // One row a page makes every cursor the row that page visited.
    const single = await walk(1);
    expect(single.cursors).toEqual(documents.rows.map((row) => row.ref));
    const mixed = await walk(3);
    expect(mixed.scanned).toBe(documents.rows.length);
    expect(mixed.orphans).toEqual([deletedProduct!, deletedRecord!].toSorted());

    const asked = [deletedRecord!, ...liveRecords];
    const embedded = await sourceTransactionRecordSearch.embedding(ctx.db, {
      ids: asked,
    });
    const live = await sourceTransactionRecordSearch.liveIds(ctx.db, asked);
    expect(live.toSorted()).toEqual(
      embedded.map((row) => row.entityId).toSorted(),
    );
  });

  it("pages every outdated or unpublished record once", async () => {
    const [v0, old, current, newer, unpublished, deleted, merged, oldest] =
      await products(8);
    const { rulesVersion } = storedEntryFor("product");
    await unwrapDb(ctx.db)
      .delete(qualitySnapshot)
      .where(eq(qualitySnapshot.kind, "product"));
    for (const [id, version] of [
      [v0, 0],
      [old, rulesVersion - 1],
      [current, rulesVersion],
      [newer, rulesVersion + 1],
      [deleted, rulesVersion - 1],
      [merged, rulesVersion - 1],
      [oldest, 1],
    ] as const) {
      await unwrapDb(ctx.db).insert(qualitySnapshot).values({
        entityId: id!,
        kind: "product",
        rulesVersion: version,
        checks: {},
      });
    }
    await unwrapDb(ctx.db).execute(sql`
      UPDATE "Entity" SET "deletedAt" = now() WHERE id = ${deleted}::uuid`);
    await unwrapDb(ctx.db).execute(sql`
      UPDATE "Entity" SET "deletedAt" = now(), "mergedIntoId" = ${current}::uuid
      WHERE id = ${merged}::uuid`);

    const visited: string[] = [];
    let after: string | undefined;
    for (;;) {
      const page = await enumerateOutdatedQuality(ctx.db, "product", after, 2);
      if (page?.kind !== "product") break;
      visited.push(...page.ids);
      if (page.ids.length < 2) break;
      after = page.ids.at(-1);
    }

    expect(visited).toEqual([v0!, old!, unpublished!, oldest!].toSorted());
  });

  const insertSearchDocs = async (
    docs: ReadonlyArray<{
      entityKind: SearchableEntity;
      entityId: string;
      title: string;
    }>,
  ) => {
    for (let offset = 0; offset < docs.length; offset += 250) {
      await unwrapDb(ctx.db)
        .insert(searchDocument)
        .values(
          docs.slice(offset, offset + 250).map((doc) => ({
            entityKind: doc.entityKind,
            entityId: doc.entityId,
            title: doc.title,
            body: doc.title,
            normalizedText: doc.title.toLowerCase(),
            searchVector: sql`to_tsvector('simple', ${doc.title})`,
            sourceHash: "synthetic-walk-hash",
          })),
        );
    }
  };

  it("matches document and embedding liveness across all liveIds ports, including large image text and joined parents", async () => {
    const rawDb = unwrapDb(ctx.db);
    const registerEntities = (
      rows: ReadonlyArray<{
        id: string;
        kind: SearchableEntity;
        shortcode: string;
      }>,
    ) => rawDb.insert(entityIdentity).values([...rows]);

    // Images: regular photo, uploaded PDF with large AiAnalysis markdown, deleted image.
    const livePhotoId = parseEntityId("image", crypto.randomUUID());
    const livePdfId = parseEntityId("image", crypto.randomUUID());
    const deletedImageId = parseEntityId("image", crypto.randomUUID());
    await registerEntities([
      { id: livePhotoId, kind: "image", shortcode: "IMG-80001" },
      { id: livePdfId, kind: "image", shortcode: "IMG-80002" },
      { id: deletedImageId, kind: "image", shortcode: "IMG-80003" },
    ]);
    await rawDb.insert(image).values([
      {
        id: livePhotoId,
        shortcode: "IMG-80001",
        key: "synthetic/photo.jpg",
        filename: "photo.jpg",
        contentType: "image/jpeg",
        size: 1024,
        status: "UPLOADED",
      },
      {
        id: livePdfId,
        shortcode: "IMG-80002",
        key: "synthetic/manual.pdf",
        filename: "manual.pdf",
        contentType: PDF_CONTENT_TYPE,
        size: 100_000,
        status: "UPLOADED",
      },
      {
        id: deletedImageId,
        shortcode: "IMG-80003",
        key: "synthetic/deleted.jpg",
        filename: "deleted.jpg",
        contentType: "image/jpeg",
        size: 1024,
        status: "UPLOADED",
        deletedAt: new Date(),
      },
    ]);
    await rawDb.insert(aiAnalysis).values({
      entityKind: "image",
      entityId: livePdfId,
      feature: "pdf-markdown",
      model: "workers-ai-to-markdown",
      promptVersion: "v1",
      inputFingerprint: "synthetic/manual.pdf",
      result: {
        markdown: "Synthetic manual body text. ".repeat(1_000),
        tokens: 5_000,
      },
    });

    // Products & Locations (including soft-deleted parents for inventory).
    const liveProductId = parseEntityId("product", crypto.randomUUID());
    const deletedProductId = parseEntityId("product", crypto.randomUUID());
    const liveLocationId = parseEntityId("location", crypto.randomUUID());
    const deletedLocationId = parseEntityId("location", crypto.randomUUID());
    await registerEntities([
      { id: liveProductId, kind: "product", shortcode: "PRD-80001" },
      { id: deletedProductId, kind: "product", shortcode: "PRD-80002" },
      { id: liveLocationId, kind: "location", shortcode: "LOC-80001" },
      { id: deletedLocationId, kind: "location", shortcode: "LOC-80002" },
    ]);
    await rawDb.insert(product).values([
      { id: liveProductId, shortcode: "PRD-80001", name: "Live Product" },
      {
        id: deletedProductId,
        shortcode: "PRD-80002",
        name: "Deleted Product",
        deletedAt: new Date(),
      },
    ]);
    await rawDb.insert(location).values([
      {
        id: liveLocationId,
        shortcode: "LOC-80001",
        name: "Live Room",
        type: "room",
      },
      {
        id: deletedLocationId,
        shortcode: "LOC-80002",
        name: "Deleted Room",
        type: "room",
        deletedAt: new Date(),
      },
    ]);

    // Expenses.
    const liveExpenseId = parseEntityId("expense", crypto.randomUUID());
    const deletedExpenseId = parseEntityId("expense", crypto.randomUUID());
    await registerEntities([
      { id: liveExpenseId, kind: "expense", shortcode: "EXP-80001" },
      { id: deletedExpenseId, kind: "expense", shortcode: "EXP-80002" },
    ]);
    await rawDb.insert(expense).values([
      {
        id: liveExpenseId,
        shortcode: "EXP-80001",
        name: "Live Expense",
        cost: moneyToMinor(10),
        costType: "materials",
        date: "2026-05-01",
      },
      {
        id: deletedExpenseId,
        shortcode: "EXP-80002",
        name: "Deleted Expense",
        cost: moneyToMinor(10),
        costType: "materials",
        date: "2026-05-01",
        deletedAt: new Date(),
      },
    ]);

    // Vendors + Purchases (including live purchase under a deleted Vendor).
    const liveVendorId = parseEntityId("vendor", crypto.randomUUID());
    const deletedVendorId = parseEntityId("vendor", crypto.randomUUID());
    const livePurchaseId = parseEntityId("purchase", crypto.randomUUID());
    const deletedPurchaseId = parseEntityId("purchase", crypto.randomUUID());
    const orphanedVendorPurchaseId = parseEntityId(
      "purchase",
      crypto.randomUUID(),
    );
    await registerEntities([
      { id: liveVendorId, kind: "vendor", shortcode: "VEN-80001" },
      { id: deletedVendorId, kind: "vendor", shortcode: "VEN-80002" },
      { id: livePurchaseId, kind: "purchase", shortcode: "PUR-80001" },
      { id: deletedPurchaseId, kind: "purchase", shortcode: "PUR-80002" },
      {
        id: orphanedVendorPurchaseId,
        kind: "purchase",
        shortcode: "PUR-80003",
      },
    ]);
    await rawDb.insert(vendor).values([
      { id: liveVendorId, shortcode: "VEN-80001", name: "Live Vendor" },
      {
        id: deletedVendorId,
        shortcode: "VEN-80002",
        name: "Deleted Vendor",
        deletedAt: new Date(),
      },
    ]);
    await rawDb.insert(purchase).values([
      {
        id: livePurchaseId,
        shortcode: "PUR-80001",
        vendorId: liveVendorId,
        orderId: "ORD-1",
        date: "2026-05-01",
      },
      {
        id: deletedPurchaseId,
        shortcode: "PUR-80002",
        vendorId: liveVendorId,
        orderId: "ORD-2",
        date: "2026-05-01",
        deletedAt: new Date(),
      },
      {
        id: orphanedVendorPurchaseId,
        shortcode: "PUR-80003",
        vendorId: deletedVendorId,
        orderId: "ORD-3",
        date: "2026-05-01",
      },
    ]);

    // FinancialAccounts + FinancialTransactions (including deleted parent account).
    const liveAccountId = parseEntityId(
      "financialAccount",
      crypto.randomUUID(),
    );
    const deletedAccountId = parseEntityId(
      "financialAccount",
      crypto.randomUUID(),
    );
    const liveTxId = parseEntityId("financialTransaction", crypto.randomUUID());
    const deletedTxId = parseEntityId(
      "financialTransaction",
      crypto.randomUUID(),
    );
    const orphanedAccountTxId = parseEntityId(
      "financialTransaction",
      crypto.randomUUID(),
    );
    await registerEntities([
      { id: liveAccountId, kind: "financialAccount", shortcode: "FAC-80001" },
      {
        id: deletedAccountId,
        kind: "financialAccount",
        shortcode: "FAC-80002",
      },
      { id: liveTxId, kind: "financialTransaction", shortcode: "FTX-80001" },
      { id: deletedTxId, kind: "financialTransaction", shortcode: "FTX-80002" },
      {
        id: orphanedAccountTxId,
        kind: "financialTransaction",
        shortcode: "FTX-80003",
      },
    ]);
    await rawDb.insert(financialAccount).values([
      {
        id: liveAccountId,
        shortcode: "FAC-80001",
        name: "Live Account",
        identity: { kind: "bank_account", accountType: "checking" },
      },
      {
        id: deletedAccountId,
        shortcode: "FAC-80002",
        name: "Deleted Account",
        identity: { kind: "bank_account", accountType: "checking" },
        deletedAt: new Date(),
      },
    ]);
    await rawDb.insert(financialTransaction).values([
      {
        id: liveTxId,
        shortcode: "FTX-80001",
        accountId: liveAccountId,
        kind: "purchase",
        status: "posted",
        amount: moneyToMinor(15),
        transactionDate: "2026-05-02",
        merchant: "Live Merchant",
      },
      {
        id: deletedTxId,
        shortcode: "FTX-80002",
        accountId: liveAccountId,
        kind: "purchase",
        status: "posted",
        amount: moneyToMinor(15),
        transactionDate: "2026-05-02",
        merchant: "Deleted Merchant",
        deletedAt: new Date(),
      },
      {
        id: orphanedAccountTxId,
        shortcode: "FTX-80003",
        accountId: deletedAccountId,
        kind: "purchase",
        status: "posted",
        amount: moneyToMinor(15),
        transactionDate: "2026-05-02",
        merchant: "Orphan Account Merchant",
      },
    ]);

    // Inventory (live, deleted entry, deleted product, deleted location).
    const liveInvId = parseEntityId("inventory", crypto.randomUUID());
    const deletedInvId = parseEntityId("inventory", crypto.randomUUID());
    const orphanedProductInvId = parseEntityId(
      "inventory",
      crypto.randomUUID(),
    );
    const orphanedLocationInvId = parseEntityId(
      "inventory",
      crypto.randomUUID(),
    );
    await registerEntities([
      { id: liveInvId, kind: "inventory", shortcode: "INV-80001" },
      { id: deletedInvId, kind: "inventory", shortcode: "INV-80002" },
      { id: orphanedProductInvId, kind: "inventory", shortcode: "INV-80003" },
      { id: orphanedLocationInvId, kind: "inventory", shortcode: "INV-80004" },
    ]);
    await rawDb.insert(inventoryEntry).values([
      {
        id: liveInvId,
        shortcode: "INV-80001",
        productId: liveProductId,
        locationId: liveLocationId,
        amountValue: 1,
        amountUnit: "each",
      },
      {
        id: deletedInvId,
        shortcode: "INV-80002",
        productId: liveProductId,
        locationId: liveLocationId,
        amountValue: 1,
        amountUnit: "each",
        deletedAt: new Date(),
      },
      {
        id: orphanedProductInvId,
        shortcode: "INV-80003",
        productId: deletedProductId,
        locationId: liveLocationId,
        amountValue: 1,
        amountUnit: "each",
      },
      {
        id: orphanedLocationInvId,
        shortcode: "INV-80004",
        productId: liveProductId,
        locationId: deletedLocationId,
        amountValue: 1,
        amountUnit: "each",
      },
    ]);

    // Source transaction records.
    const [deletedStrId, liveStrId] = await sourceRecords(2);
    await rawDb.execute(
      sql`UPDATE "SourceTransactionRecord" SET "deletedAt" = now() WHERE id = ${deletedStrId}::uuid`,
    );

    const cases = [
      {
        kind: "image" as const,
        port: imageSearch,
        asked: [livePhotoId, livePdfId, deletedImageId],
        expectedLive: [livePhotoId, livePdfId],
      },
      {
        kind: "product" as const,
        port: productSearch,
        asked: [liveProductId, deletedProductId],
        expectedLive: [liveProductId],
      },
      {
        kind: "expense" as const,
        port: expenseSearch,
        asked: [liveExpenseId, deletedExpenseId],
        expectedLive: [liveExpenseId],
      },
      {
        kind: "purchase" as const,
        port: purchaseSearch,
        asked: [livePurchaseId, deletedPurchaseId, orphanedVendorPurchaseId],
        expectedLive: [livePurchaseId],
      },
      {
        kind: "financialTransaction" as const,
        port: financialTransactionSearch,
        asked: [liveTxId, deletedTxId, orphanedAccountTxId],
        expectedLive: [liveTxId],
      },
      {
        kind: "inventory" as const,
        port: inventorySearch,
        asked: [
          liveInvId,
          deletedInvId,
          orphanedProductInvId,
          orphanedLocationInvId,
        ],
        expectedLive: [liveInvId],
      },
      {
        kind: "sourceTransactionRecord" as const,
        port: sourceTransactionRecordSearch,
        asked: [liveStrId!, deletedStrId!],
        expectedLive: [liveStrId!],
      },
    ];

    for (const entry of cases) {
      expect(await entry.port.liveIds(ctx.db, [])).toEqual([]);
      const live = await entry.port.liveIds(ctx.db, entry.asked);
      const embedded = await entry.port.embedding(ctx.db, { ids: entry.asked });
      const documentSql = entry.port.document({
        types: sql`${entry.kind}`,
        requested: requestedRecords(
          entry.asked.map((id) => ({ entity: entry.kind, id })),
        ),
        bounded: () => sql`TRUE`,
        entityIds: entry.asked,
      });
      const documented = await rawDb.execute<{ entityId: string }>(sql`
        SELECT doc."entityId" FROM (
          SELECT NULL::text AS "entityKind", NULL::text AS "entityId",
            NULL::text AS shortcode, NULL::text AS title, NULL::text AS subtitle,
            NULL::text AS "typeHint", ARRAY[]::text[] AS aliases,
            ARRAY[]::text[] AS keywords WHERE false
          UNION ALL
          ${documentSql}
        ) doc
      `);
      const embeddedSet = new Set(embedded.map((row) => row.entityId));
      const intersected = documented.rows
        .map((row) => row.entityId)
        .filter((id) => embeddedSet.has(id));
      const sortIds = (ids: readonly string[]) =>
        ids.toSorted((left, right) => left.localeCompare(right));
      expect(sortIds(live)).toEqual(sortIds(entry.expectedLive));
      expect(sortIds(live)).toEqual(sortIds(intersected));
    }

    const allRefs = cases.flatMap((entry) =>
      entry.asked.map((entityId) => ({ entityKind: entry.kind, entityId })),
    );
    const orphans = await getOrphanedSearchDocumentRefs(ctx.db, allRefs);
    expect(
      orphans.map((ref) => `${ref.entityKind}:${ref.entityId}`).toSorted(),
    ).toEqual(
      [
        `image:${deletedImageId}`,
        `product:${deletedProductId}`,
        `expense:${deletedExpenseId}`,
        `purchase:${deletedPurchaseId}`,
        `purchase:${orphanedVendorPurchaseId}`,
        `financialTransaction:${deletedTxId}`,
        `financialTransaction:${orphanedAccountTxId}`,
        `inventory:${deletedInvId}`,
        `inventory:${orphanedProductInvId}`,
        `inventory:${orphanedLocationInvId}`,
        `sourceTransactionRecord:${deletedStrId}`,
      ].toSorted(),
    );
  });

  it("handles empty, exact-multiple, mixed-kind, and 500-row page bounds without silent truncation", async () => {
    const rawDb = unwrapDb(ctx.db);
    await rawDb.execute(sql`DELETE FROM "SearchDocument"`);
    expect(
      await getSearchDocumentOrphanPage(ctx.db, { pageSize: 500 }),
    ).toEqual({
      refs: [],
      nextCursor: null,
      scannedCount: 0,
      orphanedCount: 0,
    });
    expect(await getOrphanedSearchDocumentRefs(ctx.db, [])).toEqual([]);

    // 505 mixed docs: 260 vendors (non-liveIds projected fallback > 250 chunk),
    // 125 images (liveIds), 120 products (liveIds), with 1 orphan per kind.
    const vendorRows = Array.from({ length: 260 }, (_, index) => ({
      id: parseEntityId("vendor", crypto.randomUUID()),
      shortcode: `VEN-${String(70000 + index)}`,
      name: `Walk Vendor ${index}`,
      deletedAt: index === 259 ? new Date() : null,
    }));
    const imageRows = Array.from({ length: 125 }, (_, index) => ({
      id: parseEntityId("image", crypto.randomUUID()),
      shortcode: `IMG-${String(70000 + index)}`,
      key: `walk/img-${index}.jpg`,
      filename: `img-${index}.jpg`,
      contentType: "image/jpeg",
      size: 512,
      status: "UPLOADED" as const,
      deletedAt: index === 124 ? new Date() : null,
    }));
    const productRows = Array.from({ length: 120 }, (_, index) => ({
      id: parseEntityId("product", crypto.randomUUID()),
      shortcode: `PRD-${String(70000 + index)}`,
      name: `Walk Product ${index}`,
      deletedAt: index === 119 ? new Date() : null,
    }));
    await rawDb.insert(entityIdentity).values([
      ...vendorRows.map((row) => ({
        id: row.id,
        kind: "vendor" as const,
        shortcode: row.shortcode,
      })),
      ...imageRows.map((row) => ({
        id: row.id,
        kind: "image" as const,
        shortcode: row.shortcode,
      })),
      ...productRows.map((row) => ({
        id: row.id,
        kind: "product" as const,
        shortcode: row.shortcode,
      })),
    ]);
    await rawDb.insert(vendor).values(vendorRows);
    await rawDb.insert(image).values(imageRows);
    await rawDb.insert(product).values(productRows);
    await insertSearchDocs([
      ...vendorRows.map((row) => ({
        entityKind: "vendor" as const,
        entityId: row.id,
        title: row.name,
      })),
      ...imageRows.map((row) => ({
        entityKind: "image" as const,
        entityId: row.id,
        title: row.filename,
      })),
      ...productRows.map((row) => ({
        entityKind: "product" as const,
        entityId: row.id,
        title: row.name,
      })),
    ]);

    const expectedOrphans = [
      `vendor:${vendorRows[259]!.id}`,
      `image:${imageRows[124]!.id}`,
      `product:${productRows[119]!.id}`,
    ].toSorted();

    // Requesting 500 scans 500 (not silently truncated to 250); requesting 1000 clamps at 500.
    const clamped = await getSearchDocumentOrphanPage(ctx.db, {
      pageSize: 1000,
    });
    expect(clamped.scannedCount).toBe(500);
    expect(clamped.nextCursor).not.toBeNull();

    const walk = async (pageSize: number) => {
      const scannedCounts: number[] = [];
      const orphans: string[] = [];
      let cursor: Parameters<typeof getSearchDocumentOrphanPage>[1];
      do {
        const page = await getSearchDocumentOrphanPage(ctx.db, {
          ...cursor,
          pageSize,
        });
        scannedCounts.push(page.scannedCount);
        orphans.push(
          ...page.refs.map((ref) => `${ref.entityKind}:${ref.entityId}`),
        );
        cursor = page.nextCursor ? { cursor: page.nextCursor } : undefined;
      } while (cursor);
      return { scannedCounts, orphans: orphans.toSorted() };
    };

    const by500 = await walk(500);
    expect(by500.scannedCounts).toEqual([500, 5]);
    expect(by500.orphans).toEqual(expectedOrphans);

    const by250 = await walk(250);
    expect(by250.scannedCounts).toEqual([250, 250, 5]);
    expect(by250.orphans).toEqual(expectedOrphans);

    // Exact-multiple boundary: 500 live docs scanned at pageSize 250 ends with a 0-row tail.
    await rawDb.execute(sql`
      DELETE FROM "SearchDocument"
      WHERE "entityId" IN (
        SELECT "entityId" FROM "SearchDocument"
        ORDER BY "entityKind" DESC, "entityId" DESC
        LIMIT 5
      )
    `);
    const exact = await walk(250);
    expect(exact.scannedCounts).toEqual([250, 250, 0]);
  });

  it("rechecks orphan candidates transactionally before retiring search documents", async () => {
    const rawDb = unwrapDb(ctx.db);
    const restoredProductId = parseEntityId("product", crypto.randomUUID());
    const restoredVendorId = parseEntityId("vendor", crypto.randomUUID());
    const restoredVendorPurchaseId = parseEntityId(
      "purchase",
      crypto.randomUUID(),
    );
    const deletedAccountId = parseEntityId(
      "financialAccount",
      crypto.randomUUID(),
    );
    const stillOrphanedTxId = parseEntityId(
      "financialTransaction",
      crypto.randomUUID(),
    );
    await rawDb.insert(entityIdentity).values([
      { id: restoredProductId, kind: "product", shortcode: "PRD-81001" },
      { id: restoredVendorId, kind: "vendor", shortcode: "VEN-81001" },
      {
        id: restoredVendorPurchaseId,
        kind: "purchase",
        shortcode: "PUR-81001",
      },
      {
        id: deletedAccountId,
        kind: "financialAccount",
        shortcode: "FAC-81001",
      },
      {
        id: stillOrphanedTxId,
        kind: "financialTransaction",
        shortcode: "FTX-81001",
      },
    ]);
    await rawDb.insert(product).values({
      id: restoredProductId,
      shortcode: "PRD-81001",
      name: "Restored Product",
      deletedAt: new Date(),
    });
    await rawDb.insert(vendor).values({
      id: restoredVendorId,
      shortcode: "VEN-81001",
      name: "Restored Vendor",
      deletedAt: new Date(),
    });
    await rawDb.insert(purchase).values({
      id: restoredVendorPurchaseId,
      shortcode: "PUR-81001",
      vendorId: restoredVendorId,
      orderId: "ORD-RECHECK",
      date: "2026-05-01",
    });
    await rawDb.insert(financialAccount).values({
      id: deletedAccountId,
      shortcode: "FAC-81001",
      name: "Deleted Account",
      identity: { kind: "bank_account", accountType: "checking" },
      deletedAt: new Date(),
    });
    await rawDb.insert(financialTransaction).values({
      id: stillOrphanedTxId,
      shortcode: "FTX-81001",
      accountId: deletedAccountId,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(19),
      transactionDate: "2026-05-02",
      merchant: "Orphaned Merchant",
    });
    await insertSearchDocs([
      {
        entityKind: "product",
        entityId: restoredProductId,
        title: "Restored Product",
      },
      {
        entityKind: "purchase",
        entityId: restoredVendorPurchaseId,
        title: "ORD-RECHECK",
      },
      {
        entityKind: "financialTransaction",
        entityId: stillOrphanedTxId,
        title: "Orphaned Merchant",
      },
    ]);

    const scan = await getSearchDocumentOrphanPage(ctx.db, { pageSize: 500 });
    expect(scan.refs.map((ref) => ref.entityId).toSorted()).toEqual(
      [
        restoredProductId,
        restoredVendorPurchaseId,
        stillOrphanedTxId,
      ].toSorted(),
    );

    // Restore the product and the purchase's vendor before retirement runs.
    await rawDb.execute(
      sql`UPDATE "Product" SET "deletedAt" = NULL WHERE id = ${restoredProductId}::uuid`,
    );
    await rawDb.execute(
      sql`UPDATE "Vendor" SET "deletedAt" = NULL WHERE id = ${restoredVendorId}::uuid`,
    );

    const retired = await retireStillOrphanedSearchArtifacts(ctx.db, scan.refs);
    expect(retired).toBe(1);

    const states = await rawDb.execute<{
      entityId: string;
      retired: boolean;
    }>(sql`
      SELECT "entityId"::text AS "entityId", "deletedAt" IS NOT NULL AS retired
      FROM "SearchDocument"
      WHERE "entityId" IN (
        ${restoredProductId}::uuid,
        ${restoredVendorPurchaseId}::uuid,
        ${stillOrphanedTxId}::uuid
      )
    `);
    expect(
      Object.fromEntries(states.rows.map((row) => [row.entityId, row.retired])),
    ).toEqual({
      [restoredProductId]: false,
      [restoredVendorPurchaseId]: false,
      [stillOrphanedTxId]: true,
    });
  });

  it("amortizes maintenance cleanup batches per Run step and resumes across batch and budget boundaries", async () => {
    const queue = captureBackgroundQueue();
    try {
      const rawDb = unwrapDb(ctx.db);
      const runCleanup = async (ports: MaintenancePorts) => {
        await rawDb.execute(sql`DELETE FROM "RunStep"`);
        await rawDb.execute(sql`DELETE FROM "Run"`);
        const launched = await launchMaintenanceRun(
          ctx.db,
          ctx.actor,
          "manual",
        );
        const [runRow] = await getDb(ctx.db)
          .select({ id: run.id, progress: run.progress })
          .from(run)
          .where(eq(run.shortcode, launched.runId));
        const runId: RunId = runRow!.id;
        const attempt = z
          .object({ attempt: z.number() })
          .parse(runRow!.progress).attempt;
        const drivers: StepPlan = [
          {
            declaration: runStepDeclaration("maintenance", "derived-refresh")!,
            driver: maintenanceStepDrivers(ports)["derived-refresh"],
          },
        ];
        for (let iteration = 0; iteration < 30; iteration++) {
          const advance = await withTestRunExecution(
            ctx.db,
            runId,
            () => advanceStepRun(ctx.db, { runId, attempt }, drivers),
            { generation: attempt },
          );
          if (advance.kind !== "continue") break;
        }
        const [step] = await readRunSteps(ctx.db, runId);
        return step!;
      };

      // Empty SearchDocument table completes in a single Run step page.
      await rawDb.execute(sql`DELETE FROM "SearchDocument"`);
      const emptyStep = await runCleanup({});
      expect(emptyStep).toMatchObject({
        state: "done",
        done: 0,
        pages: 1,
        cursor: null,
      });

      // Seed 12 mixed docs (4 images, 4 products, 4 vendors), 1 orphan per kind.
      const imageRows = Array.from({ length: 4 }, (_, index) => ({
        id: parseEntityId("image", crypto.randomUUID()),
        shortcode: `IMG-8200${index}`,
        key: `amort/img-${index}.jpg`,
        filename: `amort-${index}.jpg`,
        contentType: "image/jpeg",
        size: 512,
        status: "UPLOADED" as const,
        deletedAt: index === 0 ? new Date() : null,
      }));
      const productRows = Array.from({ length: 4 }, (_, index) => ({
        id: parseEntityId("product", crypto.randomUUID()),
        shortcode: `PRD-8200${index}`,
        name: `Amort Product ${index}`,
        deletedAt: index === 2 ? new Date() : null,
      }));
      const vendorRows = Array.from({ length: 4 }, (_, index) => ({
        id: parseEntityId("vendor", crypto.randomUUID()),
        shortcode: `VEN-8200${index}`,
        name: `Amort Vendor ${index}`,
        deletedAt: index === 3 ? new Date() : null,
      }));
      await rawDb.insert(entityIdentity).values([
        ...imageRows.map((row) => ({
          id: row.id,
          kind: "image" as const,
          shortcode: row.shortcode,
        })),
        ...productRows.map((row) => ({
          id: row.id,
          kind: "product" as const,
          shortcode: row.shortcode,
        })),
        ...vendorRows.map((row) => ({
          id: row.id,
          kind: "vendor" as const,
          shortcode: row.shortcode,
        })),
      ]);
      await rawDb.insert(image).values(imageRows);
      await rawDb.insert(product).values(productRows);
      await rawDb.insert(vendor).values(vendorRows);
      await insertSearchDocs([
        ...imageRows.map((row) => ({
          entityKind: "image" as const,
          entityId: row.id,
          title: row.filename,
        })),
        ...productRows.map((row) => ({
          entityKind: "product" as const,
          entityId: row.id,
          title: row.name,
        })),
        ...vendorRows.map((row) => ({
          entityKind: "vendor" as const,
          entityId: row.id,
          title: row.name,
        })),
      ]);
      const expectedRetired = [
        imageRows[0]!.id,
        productRows[2]!.id,
        vendorRows[3]!.id,
      ].toSorted();
      const retiredIds = async () =>
        (
          await rawDb.execute<{ entityId: string }>(sql`
            SELECT "entityId"::text AS "entityId"
            FROM "SearchDocument"
            WHERE "deletedAt" IS NOT NULL
          `)
        ).rows
          .map((row) => row.entityId)
          .toSorted();

      // Amortizes all 4 reader batches (3 rows each) + empty tail into 1 Run step page.
      const amortized = await runCleanup({
        pageSize: { searchCleanup: 3 },
        searchCleanupMaxBatches: 10,
      });
      expect(amortized).toMatchObject({
        state: "done",
        done: 3,
        pages: 1,
        cursor: null,
      });
      expect(amortized.meta?.page?.timings?.scan).toBeTypeOf("number");
      expect(await retiredIds()).toEqual(expectedRetired);

      // Resumes cleanly across step pages when batch cap triggers.
      await rawDb.execute(sql`UPDATE "SearchDocument" SET "deletedAt" = NULL`);
      const batchCapped = await runCleanup({
        pageSize: { searchCleanup: 3 },
        searchCleanupMaxBatches: 2,
      });
      expect(batchCapped).toMatchObject({
        state: "done",
        done: 3,
        cursor: null,
      });
      expect(batchCapped.pages).toBeGreaterThan(1);
      expect(await retiredIds()).toEqual(expectedRetired);

      // Resumes cleanly across step pages when time budget triggers after 1 batch.
      await rawDb.execute(sql`UPDATE "SearchDocument" SET "deletedAt" = NULL`);
      const budgetCapped = await runCleanup({
        pageSize: { searchCleanup: 3 },
        searchCleanupBudgetMs: 0,
      });
      expect(budgetCapped).toMatchObject({
        state: "done",
        done: 3,
        cursor: null,
      });
      expect(budgetCapped.pages).toBeGreaterThan(1);
      expect(await retiredIds()).toEqual(expectedRetired);
    } finally {
      queue.restore();
    }
  });
});
