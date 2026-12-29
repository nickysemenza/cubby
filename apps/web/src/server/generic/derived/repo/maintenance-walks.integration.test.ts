import { parseEntityId, type RunId } from "@cubby/schemas/identifiers";
import { PDF_CONTENT_TYPE } from "@cubby/schemas/image";
import { runStepDeclaration } from "@cubby/schemas/run-fields";
import type { SearchableEntity } from "@cubby/schemas/search";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { eq, sql } from "drizzle-orm";
import { raceUniqueInsert, withTestDb } from "tooling/test/test-setup";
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
import { getDb, unwrapDb, withTransaction } from "~/server/db/helpers/core";
import { requested as requestedRecords } from "~/server/db/helpers/requested";
import {
  aiAnalysis,
  entityIdentity,
  externalSource,
  image,
  product,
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
  seedSearchDocumentEmbedding,
  selectRetiredVectorTombstones,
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

const sortStrings = (values: readonly string[]) =>
  values.toSorted((left, right) => left.localeCompare(right));

describe("maintenance walks", () => {
  const ctx = withTestDb();
  const rawDb = () => unwrapDb(ctx.db);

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
    await rawDb()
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

  const insertSearchDocs = async (
    docs: ReadonlyArray<{
      entityKind: SearchableEntity;
      entityId: string;
      title: string;
    }>,
  ) => {
    for (let offset = 0; offset < docs.length; offset += 250) {
      await rawDb()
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

  const seedBulkDocs = async (
    kind: "vendor" | "image" | "product",
    count: number,
    base: number,
    isDeleted: (index: number) => boolean,
  ) => {
    const prefix = { vendor: "VEN", image: "IMG", product: "PRD" }[kind];
    const rows = Array.from({ length: count }, (_, index) => ({
      id: parseEntityId(kind, crypto.randomUUID()),
      shortcode: `${prefix}-${base + index}`,
      name: `Walk ${kind} ${base + index}`,
      deletedAt: isDeleted(index) ? new Date() : null,
    }));
    await rawDb()
      .insert(entityIdentity)
      .values(rows.map(({ id, shortcode }) => ({ id, kind, shortcode })));
    if (kind === "vendor")
      await rawDb()
        .insert(vendor)
        .values(rows.map((r) => ({ ...r, id: parseEntityId("vendor", r.id) })));
    else if (kind === "product")
      await rawDb()
        .insert(product)
        .values(
          rows.map((r) => ({ ...r, id: parseEntityId("product", r.id) })),
        );
    else
      await rawDb()
        .insert(image)
        .values(
          rows.map(({ id, shortcode, name, deletedAt }) => ({
            id: parseEntityId("image", id),
            shortcode,
            key: `walk/${shortcode}.jpg`,
            filename: `${name}.jpg`,
            contentType: "image/jpeg",
            size: 512,
            status: "UPLOADED" as const,
            deletedAt,
          })),
        );
    await insertSearchDocs(
      rows.map(({ id, name }) => ({
        entityKind: kind,
        entityId: id,
        title: name,
      })),
    );
    return rows.map((row) => row.id);
  };

  const walkOrphans = async (pageSize: number) => {
    const cursors: string[] = [];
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
      if (page.nextCursor)
        cursors.push(
          `${page.nextCursor.entityKind}:${page.nextCursor.entityId}`,
        );
    } while (cursor);
    return {
      cursors,
      scannedCounts,
      scanned: scannedCounts.reduce((sum, count) => sum + count, 0),
      orphans: sortStrings(orphans),
    };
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

    // One row a page makes every cursor the row that page visited.
    const single = await walkOrphans(1);
    expect(single.cursors).toEqual(documents.rows.map((row) => row.ref));
    const mixed = await walkOrphans(3);
    expect(mixed.scanned).toBe(documents.rows.length);
    expect(mixed.orphans).toEqual(
      sortStrings([
        `product:${deletedProduct}`,
        `sourceTransactionRecord:${deletedRecord}`,
      ]),
    );

    const asked = [deletedRecord!, ...liveRecords];
    const embedded = await sourceTransactionRecordSearch.embedding(ctx.db, {
      ids: asked,
    });
    const live = await sourceTransactionRecordSearch.liveIds(ctx.db, asked);
    expect(sortStrings(live)).toEqual(
      sortStrings(embedded.map((row) => row.entityId)),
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

  it("matches document and embedding liveness across liveIds ports, joined parents, and retirement recheck", async () => {
    const del = new Date();
    const mkImg = (
      name: string,
      contentType = "image/jpeg",
      deletedAt?: Date,
    ) =>
      insertWithShortcode(ctx.db, "image", {
        key: `synthetic/${name}`,
        filename: name,
        contentType,
        size: 512,
        status: "UPLOADED",
        ...(deletedAt ? { deletedAt } : {}),
      });
    const mkExp = (name: string, deletedAt?: Date) =>
      insertWithShortcode(ctx.db, "expense", {
        name,
        cost: moneyToMinor(10),
        costType: "materials",
        date: "2026-05-01",
        ...(deletedAt ? { deletedAt } : {}),
      });
    const mkPur = (
      vendorId: typeof liveVen.id,
      orderId: string,
      deletedAt?: Date,
    ) =>
      insertWithShortcode(ctx.db, "purchase", {
        vendorId,
        orderId,
        date: "2026-05-01",
        ...(deletedAt ? { deletedAt } : {}),
      });
    const mkTx = (accountId: typeof liveAcct.id, deletedAt?: Date) =>
      insertWithShortcode(ctx.db, "financialTransaction", {
        accountId,
        kind: "purchase",
        status: "posted",
        amount: moneyToMinor(15),
        transactionDate: "2026-05-02",
        ...(deletedAt ? { deletedAt } : {}),
      });
    const mkInv = (
      productId: typeof liveProd.id,
      locationId: typeof liveLoc.id,
      deletedAt?: Date,
    ) =>
      insertWithShortcode(ctx.db, "inventory", {
        productId,
        locationId,
        amountValue: 1,
        amountUnit: "each",
        ...(deletedAt ? { deletedAt } : {}),
      });

    const livePhoto = await mkImg("photo.jpg");
    const livePdf = await mkImg("manual.pdf", PDF_CONTENT_TYPE);
    const delImg = await mkImg("gone.jpg", "image/jpeg", del);
    await rawDb()
      .insert(aiAnalysis)
      .values({
        entityKind: "image",
        entityId: livePdf.id,
        feature: "pdf-markdown",
        model: "workers-ai-to-markdown",
        promptVersion: "v1",
        inputFingerprint: livePdf.key,
        result: { markdown: "Synthetic manual. ".repeat(1_000), tokens: 4000 },
      });

    const liveProd = await insertWithShortcode(ctx.db, "product", {
      name: "Live",
    });
    const delProd = await insertWithShortcode(ctx.db, "product", {
      name: "Gone",
    });
    const liveLoc = await insertWithShortcode(ctx.db, "location", {
      name: "Room",
      type: "room",
    });
    const delLoc = await insertWithShortcode(ctx.db, "location", {
      name: "Gone Room",
      type: "room",
    });
    const liveExp = await mkExp("Live");
    const delExp = await mkExp("Gone", del);
    const liveVen = await insertWithShortcode(ctx.db, "vendor", {
      name: "Live Vendor",
    });
    const delVen = await insertWithShortcode(ctx.db, "vendor", {
      name: "Gone Vendor",
    });
    const livePur = await mkPur(liveVen.id, "ORD-1");
    const delPur = await mkPur(liveVen.id, "ORD-2", del);
    const delVenPur = await mkPur(delVen.id, "ORD-3");
    const acctIdentity = {
      kind: "bank_account" as const,
      accountType: "checking" as const,
    };
    const liveAcct = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Live Acct",
      identity: acctIdentity,
    });
    const delAcct = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Gone Acct",
      identity: acctIdentity,
    });
    const liveTx = await mkTx(liveAcct.id);
    const delTx = await mkTx(liveAcct.id, del);
    const delAcctTx = await mkTx(delAcct.id);
    const liveInv = await mkInv(liveProd.id, liveLoc.id);
    const delInv = await mkInv(liveProd.id, liveLoc.id, del);
    const delProdInv = await mkInv(delProd.id, liveLoc.id);
    const delLocInv = await mkInv(liveProd.id, delLoc.id);
    const [delStrId, liveStrId] = await sourceRecords(2);

    // Soft-delete parents and source record behind the write paths.
    await rawDb().execute(
      sql`UPDATE "Product" SET "deletedAt" = now() WHERE id = ${delProd.id}::uuid`,
    );
    await rawDb().execute(
      sql`UPDATE "Location" SET "deletedAt" = now() WHERE id = ${delLoc.id}::uuid`,
    );
    await rawDb().execute(
      sql`UPDATE "Vendor" SET "deletedAt" = now() WHERE id = ${delVen.id}::uuid`,
    );
    await rawDb().execute(
      sql`UPDATE "FinancialAccount" SET "deletedAt" = now() WHERE id = ${delAcct.id}::uuid`,
    );
    await rawDb().execute(
      sql`UPDATE "SourceTransactionRecord" SET "deletedAt" = now() WHERE id = ${delStrId}::uuid`,
    );

    const cases = [
      {
        kind: "image" as const,
        port: imageSearch,
        asked: [livePhoto.id, livePdf.id, delImg.id],
        live: [livePhoto.id, livePdf.id],
      },
      {
        kind: "product" as const,
        port: productSearch,
        asked: [liveProd.id, delProd.id],
        live: [liveProd.id],
      },
      {
        kind: "expense" as const,
        port: expenseSearch,
        asked: [liveExp.id, delExp.id],
        live: [liveExp.id],
      },
      {
        kind: "purchase" as const,
        port: purchaseSearch,
        asked: [livePur.id, delPur.id, delVenPur.id],
        live: [livePur.id],
      },
      {
        kind: "financialTransaction" as const,
        port: financialTransactionSearch,
        asked: [liveTx.id, delTx.id, delAcctTx.id],
        live: [liveTx.id],
      },
      {
        kind: "inventory" as const,
        port: inventorySearch,
        asked: [liveInv.id, delInv.id, delProdInv.id, delLocInv.id],
        live: [liveInv.id],
      },
      {
        kind: "sourceTransactionRecord" as const,
        port: sourceTransactionRecordSearch,
        asked: [liveStrId!, delStrId!],
        live: [liveStrId!],
      },
    ];

    for (const entry of cases) {
      expect(await entry.port.liveIds(ctx.db, [])).toEqual([]);
      const live = await entry.port.liveIds(ctx.db, entry.asked);
      const embedded = new Set(
        (await entry.port.embedding(ctx.db, { ids: entry.asked })).map(
          (row) => row.entityId,
        ),
      );
      const documented = await rawDb().execute<{ entityId: string }>(sql`
        SELECT doc."entityId" FROM (
          SELECT NULL::text AS "entityKind", NULL::text AS "entityId",
            NULL::text AS shortcode, NULL::text AS title, NULL::text AS subtitle,
            NULL::text AS "typeHint", ARRAY[]::text[] AS aliases,
            ARRAY[]::text[] AS keywords WHERE false
          UNION ALL
          ${entry.port.document({
            types: sql`${entry.kind}`,
            requested: requestedRecords(
              entry.asked.map((id) => ({ entity: entry.kind, id })),
            ),
            bounded: () => sql`TRUE`,
            entityIds: entry.asked,
          })}
        ) doc
      `);
      const intersected = documented.rows
        .map((row) => row.entityId)
        .filter((id) => embedded.has(id));
      expect(sortStrings(live)).toEqual(sortStrings(entry.live));
      expect(sortStrings(live)).toEqual(sortStrings(intersected));
    }

    const orphans = await getOrphanedSearchDocumentRefs(
      ctx.db,
      cases.flatMap((e) =>
        e.asked.map((entityId) => ({ entityKind: e.kind, entityId })),
      ),
    );
    expect(
      sortStrings(orphans.map((r) => `${r.entityKind}:${r.entityId}`)),
    ).toEqual(
      sortStrings([
        `image:${delImg.id}`,
        `product:${delProd.id}`,
        `expense:${delExp.id}`,
        `purchase:${delPur.id}`,
        `purchase:${delVenPur.id}`,
        `financialTransaction:${delTx.id}`,
        `financialTransaction:${delAcctTx.id}`,
        `inventory:${delInv.id}`,
        `inventory:${delProdInv.id}`,
        `inventory:${delLocInv.id}`,
        `sourceTransactionRecord:${delStrId}`,
      ]),
    );

    // Transactional recheck: restore product + purchase's vendor before retiring.
    await rawDb().execute(sql`DELETE FROM "SearchDocument"`);
    await insertSearchDocs([
      { entityKind: "product", entityId: delProd.id, title: "Restored" },
      { entityKind: "purchase", entityId: delVenPur.id, title: "Restored Ven" },
      {
        entityKind: "financialTransaction",
        entityId: delAcctTx.id,
        title: "Orphaned Tx",
      },
    ]);
    const scan = await getSearchDocumentOrphanPage(ctx.db, { pageSize: 500 });
    await rawDb().execute(
      sql`UPDATE "Product" SET "deletedAt" = NULL WHERE id = ${delProd.id}::uuid`,
    );
    await rawDb().execute(
      sql`UPDATE "Vendor" SET "deletedAt" = NULL WHERE id = ${delVen.id}::uuid`,
    );
    expect(await retireStillOrphanedSearchArtifacts(ctx.db, scan.refs)).toBe(1);
    const retired = await rawDb().execute<{ entityId: string }>(
      sql`SELECT "entityId"::text AS "entityId" FROM "SearchDocument" WHERE "deletedAt" IS NOT NULL`,
    );
    expect(retired.rows.map((row) => row.entityId)).toEqual([delAcctTx.id]);
  });

  it("handles empty, exact-multiple, mixed fallback (>250), and 500-row bounds without silent truncation", async () => {
    await rawDb().execute(sql`DELETE FROM "SearchDocument"`);
    expect(
      await getSearchDocumentOrphanPage(ctx.db, { pageSize: 500 }),
    ).toEqual({
      refs: [],
      nextCursor: null,
      scannedCount: 0,
      orphanedCount: 0,
    });
    expect(await getOrphanedSearchDocumentRefs(ctx.db, [])).toEqual([]);

    const vendorIds = await seedBulkDocs(
      "vendor",
      260,
      70000,
      (i) => i === 259,
    );
    const imageIds = await seedBulkDocs("image", 125, 70000, (i) => i === 124);
    const prodIds = await seedBulkDocs("product", 120, 70000, (i) => i === 119);
    const expected = sortStrings([
      `vendor:${vendorIds[259]}`,
      `image:${imageIds[124]}`,
      `product:${prodIds[119]}`,
    ]);

    expect(
      (await getSearchDocumentOrphanPage(ctx.db, { pageSize: 1000 }))
        .scannedCount,
    ).toBe(500);
    const by500 = await walkOrphans(500);
    const by250 = await walkOrphans(250);
    expect(by500.scannedCounts).toEqual([500, 5]);
    expect(by250.scannedCounts).toEqual([250, 250, 5]);
    expect(by500.orphans).toEqual(expected);
    expect(by250.orphans).toEqual(expected);

    await rawDb().execute(sql`
      DELETE FROM "SearchDocument" WHERE "entityId" IN (
        SELECT "entityId" FROM "SearchDocument"
        ORDER BY "entityKind" DESC, "entityId" DESC LIMIT 5
      )
    `);
    expect((await walkOrphans(250)).scannedCounts).toEqual([250, 250, 0]);
  });

  it("preserves an embedded purchase when its vendor is restored during retirement", async () => {
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic original seller",
    });
    const purchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: seller.id,
      orderId: "synthetic-restoration",
      date: "2026-05-01",
    });
    const ref = { entityKind: "purchase", entityId: purchase.id } as const;
    await refreshSearchDocument(ctx.db, ref.entityKind, ref.entityId);
    await seedSearchDocumentEmbedding(ctx.db, ref);
    await rawDb()
      .update(vendor)
      .set({ deletedAt: new Date() })
      .where(eq(vendor.id, seller.id));
    const { refs } = await getSearchDocumentOrphanPage(ctx.db);
    expect(refs).toContainEqual(ref);

    const queue = captureBackgroundQueue();
    try {
      const { winner, loser } = await raceUniqueInsert(ctx, {
        winner: ({ releaseSignal, markWinnerReady }) =>
          withTransaction(ctx.db, async (tx) => {
            await tx
              .update(vendor)
              .set({ deletedAt: null, name: "Synthetic restored seller" })
              .where(eq(vendor.id, seller.id));
            const result = await refreshSearchDocument(
              tx,
              ref.entityKind,
              ref.entityId,
            );
            markWinnerReady();
            await releaseSignal;
            return result;
          }),
        loser: () => retireStillOrphanedSearchArtifacts(ctx.db, [ref]),
      });
      expect(winner.status).toBe("upserted");
      expect(loser).toBe(0);
      const [document] = await rawDb()
        .select({
          title: searchDocument.title,
          deletedAt: searchDocument.deletedAt,
          embeddedAt: searchDocument.embeddedAt,
        })
        .from(searchDocument)
        .where(eq(searchDocument.entityId, ref.entityId));
      expect(document).toEqual({
        title: expect.stringContaining("Synthetic restored seller"),
        deletedAt: null,
        embeddedAt: expect.any(Date),
      });
      expect(await selectRetiredVectorTombstones(ctx.db)).toEqual([]);
      expect(queue.messages).not.toContainEqual(
        expect.objectContaining({ kind: "embedding_sync", entity: "purchase" }),
      );
    } finally {
      queue.restore();
    }
  });

  it("coalesces empty cleanup batches and checkpoints retirements within the Run page limits", async () => {
    const queue = captureBackgroundQueue();
    try {
      const driveCleanup = async (ports: MaintenancePorts) => {
        await rawDb().execute(sql`DELETE FROM "RunStep"`);
        await rawDb().execute(sql`DELETE FROM "Run"`);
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
        const doneAfterPage: number[] = [];
        for (let i = 0; i < 30; i++) {
          const advance = await withTestRunExecution(
            ctx.db,
            runId,
            () => advanceStepRun(ctx.db, { runId, attempt }, drivers),
            { generation: attempt },
          );
          const [step] = await readRunSteps(ctx.db, runId);
          if (advance.kind !== "continue")
            return { step: step!, doneAfterPage };
          doneAfterPage.push(step!.done);
        }
        throw new Error("cleanup Run did not finish");
      };

      const retiredIds = async () =>
        sortStrings(
          (
            await rawDb().execute<{ entityId: string }>(
              sql`SELECT "entityId"::text AS "entityId" FROM "SearchDocument" WHERE "deletedAt" IS NOT NULL`,
            )
          ).rows.map((row) => row.entityId),
        );

      await rawDb().execute(sql`DELETE FROM "SearchDocument"`);
      expect((await driveCleanup({})).step).toMatchObject({
        state: "done",
        done: 0,
        pages: 1,
        cursor: null,
      });

      await seedBulkDocs("product", 12, 81000, () => false);
      for (const { limits, pages } of [
        { limits: { maxBatches: 10 }, pages: 1 },
        { limits: { maxBatches: 2 }, pages: 3 },
        { limits: { budgetMs: 0 }, pages: 5 },
      ]) {
        const result = await driveCleanup({
          searchCleanup: { pageSize: 3, ...limits },
        });
        expect(result.step).toMatchObject({
          state: "done",
          done: 0,
          pages,
          cursor: null,
        });
      }
      expect(await retiredIds()).toEqual([]);
      await rawDb().execute(sql`DELETE FROM "SearchDocument"`);

      const imageIds = await seedBulkDocs("image", 4, 82000, (i) => i === 0);
      const prodIds = await seedBulkDocs("product", 4, 82000, (i) => i === 2);
      const vendorIds = await seedBulkDocs("vendor", 4, 82000, (i) => i === 3);
      const expected = sortStrings([imageIds[0]!, prodIds[2]!, vendorIds[3]!]);

      const mixed = await driveCleanup({
        searchCleanup: { pageSize: 4, maxBatches: 10 },
      });
      expect(mixed.step).toMatchObject({
        state: "done",
        done: 3,
        pages: 4,
        cursor: null,
      });
      expect(mixed.doneAfterPage).toEqual([1, 2, 3, 3]);
      expect(await retiredIds()).toEqual(expected);

      // A retirement limit smaller than the scan size caps each checkpoint.
      await rawDb().execute(sql`DELETE FROM "SearchDocument"`);
      const orphanIds = await seedBulkDocs("product", 5, 83000, () => true);
      const bounded = await driveCleanup({
        searchCleanup: { pageSize: 3, maxBatches: 10, maxRetired: 2 },
      });
      expect(bounded.doneAfterPage).toEqual([2, 4, 5]);
      expect(bounded.step).toMatchObject({
        state: "done",
        done: 5,
        pages: 3,
        cursor: null,
      });
      expect(await retiredIds()).toEqual(sortStrings(orphanIds));
    } finally {
      queue.restore();
    }
  });
});
