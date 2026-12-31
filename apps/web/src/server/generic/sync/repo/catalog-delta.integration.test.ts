import {
  CATALOG_NOTES_PREVIEW_MAX_CHARS,
  CATALOG_SYNC_SCHEMA_VERSION,
  catalogDeltaItemSchema,
  catalogSyncEntitySchema,
  type CatalogDeltaItem,
  type CatalogDeltaUpsertItem,
} from "@cubby/schemas/sync";
import { sql } from "drizzle-orm";
import { createPostgresPool } from "tooling/db/postgres-pool";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { updateProduct } from "~/domains/product/server/repo/crud";
import { mergeProducts } from "~/domains/product/server/repo/merge";
import { deleteTasks } from "~/domains/task/server/repo/crud";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  markSearchDocumentsEmbedded,
  prepareSearchDocuments,
  publishPreparedSearchDocuments,
} from "~/server/generic/search/repo/search-document";
import {
  createIngredientFixture,
  createLocationFixture,
  createProductIdentityFixture,
  createRecipeFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import {
  encodeCatalogDeltaCursor,
  formatCatalogMemberKey,
  parseCatalogDeltaCursor,
  readCatalogDelta,
} from "./catalog-delta";

const TEST_ORIGIN = "http://localhost:3000";
const TEST_MEMBER_KEY = formatCatalogMemberKey({
  memberShortcode: "LPY-TEST1",
  userId: "user-test-1",
});

async function refreshDocs(
  db: Parameters<typeof prepareSearchDocuments>[0],
  refs: Parameters<typeof prepareSearchDocuments>[1],
) {
  const prepared = await prepareSearchDocuments(db, refs);
  await publishPreparedSearchDocuments(db, prepared);
}

describe("sync.catalogDelta", () => {
  const ctx = withTestDb("mcp");

  it("bootstraps paginated catalog across entity kinds with compact fields and excludes historical tombstones", async () => {
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic Copper Kettle",
        aliases: ["Pour Over Boiler", "Stovetop Kettle"],
        notes: `${"Long kettle tasting notes ".repeat(40)}tail`,
      }),
      ctx.actor,
    );
    const ingredient = await createIngredientFixture(
      ctx.db,
      { name: "Synthetic Cardamom Pods", aliases: ["Green Cardamom"] },
      ctx.actor,
    );
    const recipe = await createRecipeFixture(
      ctx.db,
      {
        name: "Synthetic Spiced Chai",
        notes: "Simmer slowly with crushed pods",
        sections: [],
      },
      ctx.actor,
    );
    const location = await createLocationFixture(
      ctx.db,
      { name: "Synthetic Tea Cabinet", type: "room", aliases: [] },
      ctx.actor,
    );
    const vendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Roastery Co",
      aliases: ["Roastery Direct"],
    });
    const project = await createRepoEntity(ctx, "project", {
      name: "Synthetic Kitchen Refresh",
      emoji: "🛠️",
    });
    const task = await createRepoEntity(ctx, "task", {
      name: "Synthetic Descale Kettle",
      projectId: project.output.id,
      trade: "other",
    });

    // Create and soft-delete a task BEFORE bootstrap so we prove historical
    // tombstones are omitted during multi-page bootstrap.
    const retiredTask = await createRepoEntity(ctx, "task", {
      name: "Synthetic Old Task",
      projectId: project.output.id,
      trade: "other",
    });

    await refreshDocs(ctx.db, [
      { entityKind: "product", entityId: product.entityId },
      { entityKind: "ingredient", entityId: ingredient.entityId },
      { entityKind: "recipe", entityId: recipe.entityId },
      { entityKind: "location", entityId: location.entityId },
      { entityKind: "vendor", entityId: vendor.entityId },
      { entityKind: "project", entityId: project.entityId },
      { entityKind: "task", entityId: task.entityId },
      { entityKind: "task", entityId: retiredTask.entityId },
    ]);

    // Populate coverImageKey, facts, and imageText on the product doc to verify
    // every compact payload field round-trips accurately.
    await getDb(ctx.db).execute(sql`
      UPDATE "SearchDocument"
      SET "coverImageKey" = 'images/synthetic-kettle.webp',
          facts = ARRAY['Tea Cabinet', '1 on hand'],
          "imageText" = 'brushed copper gooseneck spout'
      WHERE "entityKind" = ${catalogSyncEntitySchema.enum.product}
        AND "entityId" = ${product.entityId}::uuid
    `);

    await deleteTasks(ctx.db, [retiredTask.output.id], ctx.actor);

    const allItems: CatalogDeltaItem[] = [];
    let cursor: string | null = null;
    let pages = 0;
    while (true) {
      pages += 1;
      const page = await readCatalogDelta(ctx.db, {
        cursor,
        limit: 2,
        member: null,
        memberKey: TEST_MEMBER_KEY,
        appOrigin: TEST_ORIGIN,
      });
      expect(page.resetRequired).toBe(false);
      expect(page.schemaVersion).toBe(CATALOG_SYNC_SCHEMA_VERSION);
      expect(page.nextCursor).not.toBeNull();
      for (const item of page.items) {
        expect(catalogDeltaItemSchema.safeParse(item).success).toBe(true);
      }
      allItems.push(...page.items);
      cursor = page.nextCursor;
      if (!page.hasMore) break;
      expect(pages).toBeLessThan(20);
    }

    expect(pages).toBeGreaterThanOrEqual(4);
    expect(allItems.every((item) => item.op === "upsert")).toBe(true);
    expect(
      allItems.some(
        (item) =>
          item.entityKind === "task" && item.entityId === retiredTask.entityId,
      ),
    ).toBe(false);

    const upserts = allItems as CatalogDeltaUpsertItem[];
    const byKey = new Map(
      upserts.map((item) => [`${item.entityKind}:${item.entityId}`, item]),
    );

    const productItem = byKey.get(`product:${product.entityId}`);
    expect(productItem).toBeDefined();
    expect(productItem!.id).toBe(product.id);
    expect(productItem!.title).toBe("Synthetic Copper Kettle");
    expect(productItem!.aliases).toEqual(
      expect.arrayContaining(["Pour Over Boiler", "Stovetop Kettle"]),
    );
    expect(productItem!.coverImageKey).toBe("images/synthetic-kettle.webp");
    expect(productItem!.facts).toEqual(["Tea Cabinet", "1 on hand"]);
    expect(productItem!.notesPreview.length).toBeLessThanOrEqual(
      CATALOG_NOTES_PREVIEW_MAX_CHARS,
    );
    expect(productItem!.notesPreview).toContain("Long kettle tasting notes");
    expect(BigInt(productItem!.revision)).toBeGreaterThan(0n);

    expect(byKey.get(`ingredient:${ingredient.entityId}`)?.id).toBe(
      ingredient.id,
    );
    expect(byKey.get(`recipe:${recipe.entityId}`)?.id).toBe(recipe.id);
    expect(byKey.get(`location:${location.entityId}`)?.id).toBe(location.id);
    expect(byKey.get(`vendor:${vendor.entityId}`)?.id).toBe(vendor.output.id);
    expect(byKey.get(`project:${project.entityId}`)?.id).toBe(
      project.output.id,
    );
    expect(byKey.get(`project:${project.entityId}`)?.emoji).toBe("🛠️");
    expect(byKey.get(`task:${task.entityId}`)?.id).toBe(task.output.id);

    // Subsequent incremental poll at end-of-bootstrap cursor is empty.
    const parsedEnd = parseCatalogDeltaCursor(cursor!);
    expect(parsedEnd?.mode).toBe("incremental");
    const idle = await readCatalogDelta(ctx.db, {
      cursor,
      limit: 50,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(idle.resetRequired).toBe(false);
    expect(idle.items).toEqual([]);
    expect(idle.hasMore).toBe(false);
  });

  it("streams incremental upserts and tombstones for create, update, soft-delete, and merge without churning on embedding-only writes", async () => {
    const initial = await readCatalogDelta(ctx.db, {
      cursor: null,
      limit: 100,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    let cursor = initial.nextCursor!;

    // 1. Create two products and a task.
    const keeper = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Olive Oil" }),
      ctx.actor,
    );
    const donor = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Olive Oil Duplicate" }),
      ctx.actor,
    );
    const task = await createRepoEntity(ctx, "task", {
      name: "Synthetic Refill Pantry",
      trade: "other",
    });

    await refreshDocs(ctx.db, [
      { entityKind: "product", entityId: keeper.entityId },
      { entityKind: "product", entityId: donor.entityId },
      { entityKind: "task", entityId: task.entityId },
    ]);

    const afterCreate = await readCatalogDelta(ctx.db, {
      cursor,
      limit: 50,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(afterCreate.resetRequired).toBe(false);
    expect(afterCreate.items).toHaveLength(3);
    expect(afterCreate.items.every((item) => item.op === "upsert")).toBe(true);
    cursor = afterCreate.nextCursor!;

    // 2. Embedding-only update must NOT bump catalogRevision or produce delta churn.
    const docRow = await getDb(ctx.db).execute<{
      id: string;
      title: string;
      body: string;
      imageText: string;
    }>(sql`
      SELECT id::text AS id, title, body, "imageText"
      FROM "SearchDocument"
      WHERE "entityKind" = ${catalogSyncEntitySchema.enum.product}
        AND "entityId" = ${keeper.entityId}::uuid
        AND ${notDeleted("SearchDocument")}
    `);
    const marked = await markSearchDocumentsEmbedded(ctx.db, [
      {
        id: docRow.rows[0]!.id,
        title: docRow.rows[0]!.title,
        body: docRow.rows[0]!.body,
        imageText: docRow.rows[0]!.imageText,
        embeddingTextHash: "synthetic-hash-v1",
      },
    ]);
    expect(marked).toBe(1);
    const afterEmbed = await readCatalogDelta(ctx.db, {
      cursor,
      limit: 50,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(afterEmbed.items).toEqual([]);
    cursor = afterEmbed.nextCursor!;

    // 3. Update keeper product -> incremental upsert with new title & higher revision.
    await updateProduct(
      ctx.db,
      keeper.entityId,
      { name: "Synthetic Extra Virgin Olive Oil" },
      ctx.actor,
    );
    await refreshDocs(ctx.db, [
      { entityKind: "product", entityId: keeper.entityId },
    ]);

    const afterUpdate = await readCatalogDelta(ctx.db, {
      cursor,
      limit: 50,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(afterUpdate.items).toHaveLength(1);
    expect(afterUpdate.items[0]).toMatchObject({
      op: "upsert",
      entityKind: "product",
      entityId: keeper.entityId,
      id: keeper.id,
      title: "Synthetic Extra Virgin Olive Oil",
    });
    cursor = afterUpdate.nextCursor!;

    // 4. Soft-delete task -> incremental delete tombstone.
    await deleteTasks(ctx.db, [task.output.id], ctx.actor);
    const afterDelete = await readCatalogDelta(ctx.db, {
      cursor,
      limit: 50,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(afterDelete.items).toHaveLength(1);
    expect(afterDelete.items[0]).toMatchObject({
      op: "delete",
      entityKind: "task",
      entityId: task.entityId,
    });
    cursor = afterDelete.nextCursor!;

    // 5. Merge donor into keeper -> donor emits delete tombstone, keeper emits upsert.
    await mergeProducts(
      ctx.db,
      { keepId: keeper.id, mergeIds: [donor.id] },
      ctx.actor,
    );
    await refreshDocs(ctx.db, [
      { entityKind: "product", entityId: keeper.entityId },
      { entityKind: "product", entityId: donor.entityId },
    ]);

    const afterMerge = await readCatalogDelta(ctx.db, {
      cursor,
      limit: 50,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    const donorEvent = afterMerge.items.find(
      (item) =>
        item.entityKind === "product" && item.entityId === donor.entityId,
    );
    const keeperEvent = afterMerge.items.find(
      (item) =>
        item.entityKind === "product" && item.entityId === keeper.entityId,
    );
    expect(donorEvent).toMatchObject({
      op: "delete",
      entityKind: "product",
      entityId: donor.entityId,
    });
    expect(keeperEvent).toMatchObject({
      op: "upsert",
      entityKind: "product",
      entityId: keeper.entityId,
      id: keeper.id,
    });
  });

  it("is commit-order safe across open transactions with both normal and inverted sequence allocation order", async () => {
    const productA = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Commit Alpha" }),
      ctx.actor,
    );
    const productB = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Commit Beta" }),
      ctx.actor,
    );
    const productC = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Commit Gamma" }),
      ctx.actor,
    );
    const productD = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Commit Delta" }),
      ctx.actor,
    );
    await refreshDocs(ctx.db, [
      { entityKind: "product", entityId: productA.entityId },
      { entityKind: "product", entityId: productB.entityId },
      { entityKind: "product", entityId: productC.entityId },
      { entityKind: "product", entityId: productD.entityId },
    ]);

    const boot = await readCatalogDelta(ctx.db, {
      cursor: null,
      limit: 100,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    let cursor = boot.nextCursor!;

    const pool = createPostgresPool({ connectionString: ctx.databaseUrl });
    try {
      // Scenario A: Tx1 acquires lower xid & lower catalogRevision and stays
      // open; Tx2 acquires higher xid & higher catalogRevision and commits.
      const tx1 = await pool.connect();
      const tx2 = await pool.connect();
      try {
        await tx1.query("BEGIN");
        await tx1.query(
          `UPDATE "SearchDocument" SET title = 'Synthetic Commit Alpha V2' WHERE "entityKind" = 'product' AND "entityId" = $1::uuid`,
          [productA.entityId],
        );

        await tx2.query("BEGIN");
        await tx2.query(
          `UPDATE "SearchDocument" SET title = 'Synthetic Commit Beta V2' WHERE "entityKind" = 'product' AND "entityId" = $1::uuid`,
          [productB.entityId],
        );
        await tx2.query("COMMIT");

        // While Tx1 is still open, xmin <= xid(Tx1) < xid(Tx2), so NEITHER
        // row may advance the client cursor past Tx1.
        const mid = await readCatalogDelta(ctx.db, {
          cursor,
          limit: 50,
          member: null,
          memberKey: TEST_MEMBER_KEY,
          appOrigin: TEST_ORIGIN,
        });
        expect(mid.items).toEqual([]);
        cursor = mid.nextCursor!;

        await tx1.query("COMMIT");

        // Once Tx1 commits, BOTH Product A and Product B arrive cleanly.
        const afterA = await readCatalogDelta(ctx.db, {
          cursor,
          limit: 50,
          member: null,
          memberKey: TEST_MEMBER_KEY,
          appOrigin: TEST_ORIGIN,
        });
        expect(afterA.items).toHaveLength(2);
        expect(
          afterA.items.map((item) =>
            item.op === "upsert"
              ? `${item.entityId}:${item.title}`
              : item.entityId,
          ),
        ).toEqual([
          `${productA.entityId}:Synthetic Commit Alpha V2`,
          `${productB.entityId}:Synthetic Commit Beta V2`,
        ]);
        cursor = afterA.nextCursor!;
      } finally {
        await tx1.query("ROLLBACK").catch(() => undefined);
        await tx2.query("ROLLBACK").catch(() => undefined);
        tx1.release();
        tx2.release();
      }

      // Scenario B (inverted nextval vs xid): txEarly acquires xid0 first, then
      // txLate acquires xid1 > xid0 and lower catalogRevision rev1 and stays open,
      // then txEarly allocates higher catalogRevision rev2 and commits first.
      const txEarly = await pool.connect();
      const txLate = await pool.connect();
      try {
        await txEarly.query("BEGIN");
        // Force txEarly to acquire its xid BEFORE txLate starts.
        await txEarly.query(`SELECT pg_current_xact_id()`);

        await txLate.query("BEGIN");
        await txLate.query(
          `UPDATE "SearchDocument" SET title = 'Synthetic Commit Gamma V2' WHERE "entityKind" = 'product' AND "entityId" = $1::uuid`,
          [productC.entityId],
        );

        await txEarly.query(
          `UPDATE "SearchDocument" SET title = 'Synthetic Commit Delta V2' WHERE "entityKind" = 'product' AND "entityId" = $1::uuid`,
          [productD.entityId],
        );
        await txEarly.query("COMMIT");

        // txEarly committed (xid0 < xmin = xid1) with a higher sequence value than
        // open txLate. Reader receives Product D and advances cursor to (xid0, rev2).
        const firstPoll = await readCatalogDelta(ctx.db, {
          cursor,
          limit: 50,
          member: null,
          memberKey: TEST_MEMBER_KEY,
          appOrigin: TEST_ORIGIN,
        });
        expect(firstPoll.items).toHaveLength(1);
        expect(firstPoll.items[0]).toMatchObject({
          op: "upsert",
          entityId: productD.entityId,
          title: "Synthetic Commit Delta V2",
        });
        cursor = firstPoll.nextCursor!;

        // Now txLate commits (xid1 > xid0, rev1 < rev2). Ordering by (catalogXid,
        // catalogRevision) guarantees Product C is STILL delivered, never skipped.
        await txLate.query("COMMIT");

        const secondPoll = await readCatalogDelta(ctx.db, {
          cursor,
          limit: 50,
          member: null,
          memberKey: TEST_MEMBER_KEY,
          appOrigin: TEST_ORIGIN,
        });
        expect(secondPoll.items).toHaveLength(1);
        expect(secondPoll.items[0]).toMatchObject({
          op: "upsert",
          entityId: productC.entityId,
          title: "Synthetic Commit Gamma V2",
        });
      } finally {
        await txEarly.query("ROLLBACK").catch(() => undefined);
        await txLate.query("ROLLBACK").catch(() => undefined);
        txEarly.release();
        txLate.release();
      }
    } finally {
      await pool.end();
    }
  });

  it("returns resetRequired on malformed, mismatched schema/member/env, or expired retention cursors", async () => {
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Reset Widget" }),
      ctx.actor,
    );
    await refreshDocs(ctx.db, [
      { entityKind: "product", entityId: product.entityId },
    ]);

    const boot = await readCatalogDelta(ctx.db, {
      cursor: null,
      limit: 50,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(boot.resetRequired).toBe(false);
    expect(boot.items).toHaveLength(1);
    const validCursor = boot.nextCursor!;
    const parsed = parseCatalogDeltaCursor(validCursor)!;
    expect(parsed).not.toBeNull();

    // Malformed cursors
    for (const badCursor of [
      "",
      "not-a-cursor",
      "v2:1:LPY:abc:i:1:1",
      "v1:bad:LPY:abc:i:1:1",
    ]) {
      const res = await readCatalogDelta(ctx.db, {
        cursor: badCursor,
        member: null,
        memberKey: TEST_MEMBER_KEY,
        appOrigin: TEST_ORIGIN,
      });
      expect(res).toEqual({
        resetRequired: true,
        schemaVersion: CATALOG_SYNC_SCHEMA_VERSION,
        serverRevision: boot.serverRevision,
        items: [],
        hasMore: false,
        nextCursor: null,
      });
    }

    // Wrong input schemaVersion
    const wrongInputSchema = await readCatalogDelta(ctx.db, {
      cursor: validCursor,
      schemaVersion: CATALOG_SYNC_SCHEMA_VERSION + 1,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(wrongInputSchema.resetRequired).toBe(true);
    expect(wrongInputSchema.nextCursor).toBeNull();

    // Wrong cursor schemaVersion
    const wrongCursorSchema = encodeCatalogDeltaCursor({
      ...parsed,
      schemaVersion: CATALOG_SYNC_SCHEMA_VERSION + 1,
    });
    expect(
      (
        await readCatalogDelta(ctx.db, {
          cursor: wrongCursorSchema,
          member: null,
          memberKey: TEST_MEMBER_KEY,
          appOrigin: TEST_ORIGIN,
        })
      ).resetRequired,
    ).toBe(true);

    // Wrong memberId / memberKey
    expect(
      (
        await readCatalogDelta(ctx.db, {
          cursor: validCursor,
          member: null,
          memberKey: "LPY-OTHER",
          appOrigin: TEST_ORIGIN,
        })
      ).resetRequired,
    ).toBe(true);

    // Wrong envFingerprint (appOrigin change)
    expect(
      (
        await readCatalogDelta(ctx.db, {
          cursor: validCursor,
          member: null,
          memberKey: TEST_MEMBER_KEY,
          appOrigin: "https://other.example.test",
        })
      ).resetRequired,
    ).toBe(true);

    // Wrong envFingerprint (explicit override)
    expect(
      (
        await readCatalogDelta(ctx.db, {
          cursor: validCursor,
          member: null,
          memberKey: TEST_MEMBER_KEY,
          appOrigin: TEST_ORIGIN,
          envFingerprintOverride: "deadbeefcafebabe",
        })
      ).resetRequired,
    ).toBe(true);

    // Expired cursor (< minRetainedRevision)
    const futureWatermark = parsed.revision + 50n;
    const stateRowId = "default";
    await getDb(ctx.db).execute(sql`
      INSERT INTO "CatalogDeltaState" ("id", "minRetainedRevision")
      VALUES (${stateRowId}, ${futureWatermark.toString()}::bigint)
      ON CONFLICT ("id") DO UPDATE
      SET "minRetainedRevision" = EXCLUDED."minRetainedRevision",
          "updatedAt" = now()
    `);
    const expired = await readCatalogDelta(ctx.db, {
      cursor: validCursor,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(expired.resetRequired).toBe(true);
    expect(expired.items).toEqual([]);
    expect(expired.nextCursor).toBeNull();

    // Fresh bootstrap after reset succeeds and returns a cursor >= minRetainedRevision
    // so the next incremental poll does NOT loop back into resetRequired.
    const reboot = await readCatalogDelta(ctx.db, {
      cursor: null,
      limit: 50,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(reboot.resetRequired).toBe(false);
    expect(reboot.items).toHaveLength(1);
    const afterReboot = await readCatalogDelta(ctx.db, {
      cursor: reboot.nextCursor,
      limit: 50,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(afterReboot.resetRequired).toBe(false);
    expect(afterReboot.items).toEqual([]);
  });

  it("excludes non-catalog financial entities such as purchase and expense", async () => {
    const vendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Corner Market",
    });
    const purchase = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2026-06-15",
    });
    const expense = await createRepoEntity(ctx, "expense", {
      name: "Synthetic Grocery Line",
      date: "2026-06-15",
      cost: 12.5,
      vendor: vendor.output.id,
      purchaseId: purchase.output.id,
      trade: "other",
    });

    await refreshDocs(ctx.db, [
      { entityKind: "vendor", entityId: vendor.entityId },
      { entityKind: "purchase", entityId: purchase.entityId },
      { entityKind: "expense", entityId: expense.entityId },
    ]);

    const res = await readCatalogDelta(ctx.db, {
      cursor: null,
      limit: 100,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(res.resetRequired).toBe(false);
    expect(res.items.map((item) => item.entityKind)).toEqual(["vendor"]);
    expect(
      res.items.some(
        (item) =>
          (item.entityKind as string) === "purchase" ||
          (item.entityKind as string) === "expense",
      ),
    ).toBe(false);
  });

  it("emits a delete tombstone during incremental sync if an entity is deleted on Entity even when SearchDocument.deletedAt is still NULL", async () => {
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Ghost Record" }),
      ctx.actor,
    );
    await refreshDocs(ctx.db, [
      { entityKind: "product", entityId: product.entityId },
    ]);

    const boot = await readCatalogDelta(ctx.db, {
      cursor: null,
      limit: 50,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(boot.items).toHaveLength(1);
    expect(boot.items[0]?.op).toBe("upsert");

    // Simulate Entity.deletedAt being set while SearchDocument is touched without
    // setting SearchDocument.deletedAt: live Entity join MUST still emit delete.
    await getDb(ctx.db).execute(sql`
      UPDATE "Entity" SET "deletedAt" = now() WHERE id = ${product.entityId}::uuid
    `);
    await getDb(ctx.db).execute(sql`
      UPDATE "SearchDocument"
      SET title = 'Synthetic Ghost Record Updated'
      WHERE "entityKind" = ${catalogSyncEntitySchema.enum.product}
        AND "entityId" = ${product.entityId}::uuid
    `);

    const delta = await readCatalogDelta(ctx.db, {
      cursor: boot.nextCursor,
      limit: 50,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(delta.items).toHaveLength(1);
    expect(delta.items[0]).toMatchObject({
      op: "delete",
      entityKind: "product",
      entityId: product.entityId,
    });
  });
});
