import { parseEntityId } from "@cubby/schemas/identifiers";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { sourceTransactionRecordSearch } from "~/domains/transaction-import/server/repo/search-read-source-transaction-record";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { unwrapDb } from "~/server/db/helpers/core";
import { externalSource, qualitySnapshot } from "~/server/db/schema";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import {
  getSearchDocumentOrphanPage,
  refreshSearchDocument,
} from "~/server/generic/search/repo/search-document";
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
});
