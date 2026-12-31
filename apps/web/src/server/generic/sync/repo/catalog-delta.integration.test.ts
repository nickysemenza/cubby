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
import type { Database } from "~/server/db";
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
  backfillPendingCatalogRevisions,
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

/**
 * In parallel CI runs, sibling Vitest databases on the same Postgres cluster
 * can hold an older write transaction open for a few milliseconds, temporarily
 * pinning cluster-wide `pg_snapshot_xmin(pg_current_snapshot())` below our
 * just-committed `catalogXid`. Wait for cluster `xmin` to advance past
 * committed `"SearchDocument"` rows in this test DB before asserting settled
 * reads (never called while a test intentionally holds an open transaction).
 */
async function waitForClusterXminSettled(db: Database) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const res = await getDb(db).execute<{ pending?: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1
        FROM "SearchDocument"
        WHERE "catalogXid" IS NOT NULL
          AND "catalogXid" >= pg_snapshot_xmin(pg_current_snapshot())
      ) AS pending
    `);
    if (!res.rows[0]?.pending) return;
    if (Date.now() >= deadline) {
      throw new Error(
        "Timed out waiting for cluster pg_snapshot_xmin to advance past committed SearchDocument rows",
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function waitForXidBelowClusterXmin(db: Database, xid: string) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const res = await getDb(db).execute<{ settled?: boolean }>(sql`
      SELECT (${xid}::xid8 < pg_snapshot_xmin(pg_current_snapshot())) AS settled
    `);
    if (res.rows[0]?.settled) return;
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for cluster pg_snapshot_xmin to advance past xid ${xid}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function readSettledCatalogDelta(
  db: Database,
  options: Parameters<typeof readCatalogDelta>[1],
) {
  await waitForClusterXminSettled(db);
  return readCatalogDelta(db, options);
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
      const page = await readSettledCatalogDelta(ctx.db, {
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
    const idle = await readSettledCatalogDelta(ctx.db, {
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
    const initial = await readSettledCatalogDelta(ctx.db, {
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

    const afterCreate = await readSettledCatalogDelta(ctx.db, {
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
    const afterEmbed = await readSettledCatalogDelta(ctx.db, {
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

    const afterUpdate = await readSettledCatalogDelta(ctx.db, {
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
    const afterDelete = await readSettledCatalogDelta(ctx.db, {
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

    const afterMerge = await readSettledCatalogDelta(ctx.db, {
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

    const boot = await readSettledCatalogDelta(ctx.db, {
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
        const afterA = await readSettledCatalogDelta(ctx.db, {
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
        const earlyXidRow = await txEarly.query<{ xid: string }>(
          `SELECT pg_current_xact_id()::text AS xid`,
        );
        const earlyXid = earlyXidRow.rows[0]!.xid;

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

        // Wait for any unrelated parallel test DB transaction older than
        // txEarly to finish; txLate stays open with xid1 > earlyXid.
        await waitForXidBelowClusterXmin(ctx.db, earlyXid);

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

        const secondPoll = await readSettledCatalogDelta(ctx.db, {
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

    const boot = await readSettledCatalogDelta(ctx.db, {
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
      const res = await readSettledCatalogDelta(ctx.db, {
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
        hasPendingCommits: false,
        nextCursor: null,
      });
    }

    // Wrong input schemaVersion
    const wrongInputSchema = await readSettledCatalogDelta(ctx.db, {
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
        await readSettledCatalogDelta(ctx.db, {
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
        await readSettledCatalogDelta(ctx.db, {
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
        await readSettledCatalogDelta(ctx.db, {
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
        await readSettledCatalogDelta(ctx.db, {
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
    const expired = await readSettledCatalogDelta(ctx.db, {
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
    const reboot = await readSettledCatalogDelta(ctx.db, {
      cursor: null,
      limit: 50,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(reboot.resetRequired).toBe(false);
    expect(reboot.items).toHaveLength(1);
    const afterReboot = await readSettledCatalogDelta(ctx.db, {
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

    const res = await readSettledCatalogDelta(ctx.db, {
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

    const boot = await readSettledCatalogDelta(ctx.db, {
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

    const delta = await readSettledCatalogDelta(ctx.db, {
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

  it("completes multi-page bootstrap cleanly when CatalogDeltaState.minRetainedRevision is above early page revisions", async () => {
    const products = [];
    for (let i = 1; i <= 5; i += 1) {
      products.push(
        await createProductIdentityFixture(
          ctx.db,
          makeProductInput({ name: `Synthetic Retention Item ${i}` }),
          ctx.actor,
        ),
      );
    }
    await refreshDocs(
      ctx.db,
      products.map((product) => ({
        entityKind: "product" as const,
        entityId: product.entityId,
      })),
    );

    // Raise minRetainedRevision strictly above all 5 items' revisions (and above
    // page 1's last row revision) so the old revision-based check would loop forever.
    const maxRevResult = await getDb(ctx.db).execute<{ maxRev: string }>(sql`
      SELECT COALESCE(MAX("catalogRevision"), 0)::text AS "maxRev"
      FROM "SearchDocument"
    `);
    const elevatedMinRetained = BigInt(maxRevResult.rows[0]!.maxRev) + 100n;
    const stateRowId = "default";
    await getDb(ctx.db).execute(sql`
      INSERT INTO "CatalogDeltaState" ("id", "minRetainedRevision")
      VALUES (${stateRowId}, ${elevatedMinRetained.toString()}::bigint)
      ON CONFLICT ("id") DO UPDATE
      SET "minRetainedRevision" = EXCLUDED."minRetainedRevision",
          "updatedAt" = now()
    `);

    const deliveredIds: string[] = [];
    let cursor: string | null = null;
    let firstPageCursor: string | null = null;
    let pages = 0;

    while (true) {
      pages += 1;
      const page = await readSettledCatalogDelta(ctx.db, {
        cursor,
        limit: 2,
        member: null,
        memberKey: TEST_MEMBER_KEY,
        appOrigin: TEST_ORIGIN,
      });
      expect(page.resetRequired).toBe(false);
      expect(page.nextCursor).not.toBeNull();
      if (pages === 1) {
        firstPageCursor = page.nextCursor;
      }
      deliveredIds.push(...page.items.map((item) => item.entityId));
      cursor = page.nextCursor;
      if (!page.hasMore) break;
      expect(pages).toBeLessThan(10);
    }

    const parsedFirst = parseCatalogDeltaCursor(firstPageCursor!);
    expect(parsedFirst).toMatchObject({
      mode: "bootstrap",
      bootstrapMinRetainedRevision: elevatedMinRetained,
    });
    expect(parsedFirst!.revision).toBeLessThan(elevatedMinRetained);

    expect(pages).toBe(3);
    expect(new Set(deliveredIds)).toEqual(
      new Set(products.map((product) => product.entityId)),
    );

    // Subsequent incremental pull succeeds without falsely tripping minRetainedRevision.
    const idle = await readSettledCatalogDelta(ctx.db, {
      cursor,
      limit: 50,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(idle.resetRequired).toBe(false);
    expect(idle.items).toEqual([]);
    expect(idle.hasMore).toBe(false);

    // New writes after bootstrap still stream cleanly in incremental mode.
    const sixth = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Retention Item 6" }),
      ctx.actor,
    );
    await refreshDocs(ctx.db, [
      { entityKind: "product", entityId: sixth.entityId },
    ]);
    const afterSixth = await readSettledCatalogDelta(ctx.db, {
      cursor: idle.nextCursor,
      limit: 50,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(afterSixth.resetRequired).toBe(false);
    expect(afterSixth.items).toHaveLength(1);
    expect(afterSixth.items[0]).toMatchObject({
      op: "upsert",
      entityKind: "product",
      entityId: sixth.entityId,
    });

    // If minRetainedRevision advances mid-bootstrap, an older bootstrap cursor resets.
    await getDb(ctx.db).execute(sql`
      UPDATE "CatalogDeltaState"
      SET "minRetainedRevision" = ${(elevatedMinRetained + 10n).toString()}::bigint,
          "updatedAt" = now()
      WHERE id = ${stateRowId}
    `);
    const staleBootstrap = await readSettledCatalogDelta(ctx.db, {
      cursor: firstPageCursor,
      limit: 2,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(staleBootstrap.resetRequired).toBe(true);
    expect(staleBootstrap.nextCursor).toBeNull();
  });

  it("emits tombstones and shortcode updates when ONLY Entity.deletedAt, Entity.mergedIntoId, or Entity.shortcode changes", async () => {
    const keeper = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Trigger Keeper" }),
      ctx.actor,
    );
    const deletedOnly = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Trigger Delete Target" }),
      ctx.actor,
    );
    const mergedOnly = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Trigger Merge Target" }),
      ctx.actor,
    );
    await refreshDocs(ctx.db, [
      { entityKind: "product", entityId: keeper.entityId },
      { entityKind: "product", entityId: deletedOnly.entityId },
      { entityKind: "product", entityId: mergedOnly.entityId },
    ]);

    // Insert a standalone Entity + SearchDocument row so we can update ONLY
    // Entity.shortcode directly (without a payload FK blocking shortcode mutation).
    const shortcodeEntityId = crypto.randomUUID();
    const initialShortcode = "PRD-TRIG1A";
    const updatedShortcode = "PRD-TRIG2B";
    await getDb(ctx.db).execute(sql`
      INSERT INTO "Entity" (id, kind, shortcode)
      VALUES (${shortcodeEntityId}::uuid, ${catalogSyncEntitySchema.enum.product}, ${initialShortcode})
    `);
    await getDb(ctx.db).execute(sql`
      INSERT INTO "SearchDocument" (
        id, "entityKind", "entityId", title, body, "normalizedText", "sourceHash"
      )
      VALUES (
        ${crypto.randomUUID()}::uuid,
        ${catalogSyncEntitySchema.enum.product},
        ${shortcodeEntityId}::uuid,
        'Synthetic Shortcode Target',
        'Synthetic Shortcode Target',
        'synthetic shortcode target',
        'synthetic-hash-shortcode'
      )
    `);

    const boot = await readSettledCatalogDelta(ctx.db, {
      cursor: null,
      limit: 50,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(boot.resetRequired).toBe(false);
    expect(boot.items).toHaveLength(4);
    let cursor = boot.nextCursor!;

    // 1. Mutate ONLY Entity.deletedAt (do NOT touch SearchDocument).
    await getDb(ctx.db).execute(sql`
      UPDATE "Entity"
      SET "deletedAt" = now()
      WHERE id = ${deletedOnly.entityId}::uuid
    `);
    const afterDeletedAt = await readSettledCatalogDelta(ctx.db, {
      cursor,
      limit: 50,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(afterDeletedAt.items).toHaveLength(1);
    expect(afterDeletedAt.items[0]).toMatchObject({
      op: "delete",
      entityKind: "product",
      entityId: deletedOnly.entityId,
    });
    cursor = afterDeletedAt.nextCursor!;

    // 2. Mutate ONLY Entity.mergedIntoId on an already-deleted entity (without
    // touching SearchDocument) AND set mergedIntoId + deletedAt on a live entity.
    await getDb(ctx.db).execute(sql`
      UPDATE "Entity"
      SET "mergedIntoId" = ${keeper.entityId}::uuid
      WHERE id = ${deletedOnly.entityId}::uuid
    `);
    await getDb(ctx.db).execute(sql`
      UPDATE "Entity"
      SET "deletedAt" = now(),
          "mergedIntoId" = ${keeper.entityId}::uuid
      WHERE id = ${mergedOnly.entityId}::uuid
    `);
    const afterMergedInto = await readSettledCatalogDelta(ctx.db, {
      cursor,
      limit: 50,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(afterMergedInto.items).toHaveLength(2);
    expect(
      afterMergedInto.items.map((item) => ({
        op: item.op,
        entityId: item.entityId,
      })),
    ).toEqual(
      expect.arrayContaining([
        { op: "delete", entityId: deletedOnly.entityId },
        { op: "delete", entityId: mergedOnly.entityId },
      ]),
    );
    cursor = afterMergedInto.nextCursor!;

    // 3. Mutate ONLY Entity.shortcode (do NOT touch SearchDocument).
    await getDb(ctx.db).execute(sql`
      UPDATE "Entity"
      SET shortcode = ${updatedShortcode}
      WHERE id = ${shortcodeEntityId}::uuid
    `);
    const afterShortcode = await readSettledCatalogDelta(ctx.db, {
      cursor,
      limit: 50,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(afterShortcode.items).toHaveLength(1);
    expect(afterShortcode.items[0]).toMatchObject({
      op: "upsert",
      entityKind: "product",
      entityId: shortcodeEntityId,
      id: updatedShortcode,
      title: "Synthetic Shortcode Target",
    });
  });

  it("reports hasPendingCommits when committed catalog rows sit at or above snapshot xmin behind an open transaction", async () => {
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Pending Commit Item" }),
      ctx.actor,
    );
    await refreshDocs(ctx.db, [
      { entityKind: "product", entityId: product.entityId },
    ]);

    const boot = await readSettledCatalogDelta(ctx.db, {
      cursor: null,
      limit: 50,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(boot.hasPendingCommits).toBe(false);
    let cursor = boot.nextCursor!;

    const pool = createPostgresPool({ connectionString: ctx.databaseUrl });
    const txA = await pool.connect();
    const txB = await pool.connect();
    try {
      // Hold txA open with an assigned xid so xmin stays pinned <= xid(txA).
      await txA.query("BEGIN");
      await txA.query("SELECT pg_current_xact_id()");

      // Commit txB at xid(txB) > xid(txA) >= xmin.
      await txB.query("BEGIN");
      await txB.query(
        `UPDATE "SearchDocument" SET title = 'Synthetic Pending Commit Item V2' WHERE "entityKind" = 'product' AND "entityId" = $1::uuid`,
        [product.entityId],
      );
      await txB.query("COMMIT");

      const whileOpen = await readCatalogDelta(ctx.db, {
        cursor,
        limit: 50,
        member: null,
        memberKey: TEST_MEMBER_KEY,
        appOrigin: TEST_ORIGIN,
      });
      expect(whileOpen.resetRequired).toBe(false);
      expect(whileOpen.items).toEqual([]);
      expect(whileOpen.hasMore).toBe(false);
      expect(whileOpen.hasPendingCommits).toBe(true);
      cursor = whileOpen.nextCursor!;

      // Roll back txA — txB's committed change is now strictly below xmin.
      await txA.query("ROLLBACK");

      const afterRollback = await readSettledCatalogDelta(ctx.db, {
        cursor,
        limit: 50,
        member: null,
        memberKey: TEST_MEMBER_KEY,
        appOrigin: TEST_ORIGIN,
      });
      expect(afterRollback.resetRequired).toBe(false);
      expect(afterRollback.items).toHaveLength(1);
      expect(afterRollback.items[0]).toMatchObject({
        op: "upsert",
        entityKind: "product",
        entityId: product.entityId,
        title: "Synthetic Pending Commit Item V2",
      });
      expect(afterRollback.hasMore).toBe(false);
      expect(afterRollback.hasPendingCommits).toBe(false);
    } finally {
      await txA.query("ROLLBACK").catch(() => undefined);
      await txB.query("ROLLBACK").catch(() => undefined);
      txA.release();
      txB.release();
      await pool.end();
    }
  });

  it("lazily backfills pre-migration rows with NULL catalogRevision/catalogXid and delivers every row", async () => {
    const products = [];
    for (let i = 1; i <= 4; i += 1) {
      products.push(
        await createProductIdentityFixture(
          ctx.db,
          makeProductInput({ name: `Synthetic Pre-Migration Item ${i}` }),
          ctx.actor,
        ),
      );
    }
    await refreshDocs(
      ctx.db,
      products.map((product) => ({
        entityKind: "product" as const,
        entityId: product.entityId,
      })),
    );

    // Simulate pre-migration rows created before the catalog columns existed.
    await getDb(ctx.db).execute(sql`
      ALTER TABLE "SearchDocument"
      DISABLE TRIGGER "SearchDocument_stamp_catalog_revision_trigger"
    `);
    try {
      await getDb(ctx.db).execute(sql`
        UPDATE "SearchDocument"
        SET "catalogRevision" = NULL,
            "catalogXid" = NULL
        WHERE "entityKind" = ${catalogSyncEntitySchema.enum.product}
      `);
    } finally {
      await getDb(ctx.db).execute(sql`
        ALTER TABLE "SearchDocument"
        ENABLE TRIGGER "SearchDocument_stamp_catalog_revision_trigger"
      `);
    }

    // Verify bounded helper stamps at most batchSize rows at a time.
    const stampedFirst = await backfillPendingCatalogRevisions(ctx.db, 2);
    expect(stampedFirst).toBe(2);

    // The first read lazily backfills the remaining 2 rows under a new xid, which
    // a sibling database's open write can keep pending. Discard that page, then
    // read all 4 rows once the backfill has settled.
    await readCatalogDelta(ctx.db, {
      cursor: null,
      limit: 2,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    const delivered: CatalogDeltaItem[] = [];
    let cursor: string | null = null;
    while (true) {
      const page = await readSettledCatalogDelta(ctx.db, {
        cursor,
        limit: 2,
        member: null,
        memberKey: TEST_MEMBER_KEY,
        appOrigin: TEST_ORIGIN,
      });
      expect(page.resetRequired).toBe(false);
      expect(page.hasPendingCommits).toBe(false);
      delivered.push(...page.items);
      cursor = page.nextCursor;
      if (!page.hasMore) break;
    }

    expect(delivered).toHaveLength(4);
    expect(new Set(delivered.map((item) => item.entityId))).toEqual(
      new Set(products.map((product) => product.entityId)),
    );
    for (const item of delivered) {
      expect(BigInt(item.revision)).toBeGreaterThan(0n);
    }

    const remainingNull = await getDb(ctx.db).execute<{ count: number }>(sql`
      SELECT count(*)::int AS count
      FROM "SearchDocument"
      WHERE "catalogRevision" IS NULL OR "catalogXid" IS NULL
    `);
    expect(remainingNull.rows[0]?.count).toBe(0);
  });

  it("rejects out-of-range numeric cursors and impossible future xid/revision cursors cleanly without SQL errors", async () => {
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Bounds Item" }),
      ctx.actor,
    );
    await refreshDocs(ctx.db, [
      { entityKind: "product", entityId: product.entityId },
    ]);

    const boot = await readSettledCatalogDelta(ctx.db, {
      cursor: null,
      limit: 50,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    const parsed = parseCatalogDeltaCursor(boot.nextCursor!)!;
    expect(parsed.mode).toBe("incremental");

    const prefix = `v1:${parsed.schemaVersion}:${parsed.memberKey}:${parsed.envFingerprint}`;

    // 1. Out-of-range bigint (> 2^63 - 1) and xid8 (> 2^64 - 1) strings must
    // fail parsing cleanly and return resetRequired: true without SQL errors.
    const outOfRangeCursors = [
      `${prefix}:i:${parsed.xid.toString()}:9223372036854775808`,
      `${prefix}:i:18446744073709551616:${parsed.revision.toString()}`,
      `${prefix}:i:999999999999999999999999999:1`,
      `${prefix}:b:18446744073709551616:0:1:1`,
      `${prefix}:b:${parsed.xid.toString()}:9223372036854775808:1:1`,
    ];
    for (const rawCursor of outOfRangeCursors) {
      expect(parseCatalogDeltaCursor(rawCursor)).toBeNull();
      const res = await readSettledCatalogDelta(ctx.db, {
        cursor: rawCursor,
        member: null,
        memberKey: TEST_MEMBER_KEY,
        appOrigin: TEST_ORIGIN,
      });
      expect(res.resetRequired).toBe(true);
      expect(res.items).toEqual([]);
      expect(res.nextCursor).toBeNull();
    }

    // 2. Syntactically valid impossible future xid, revision, and bootstrap ceilingXid
    // must return resetRequired: true instead of suppressing future deltas.
    const futureCursors = [
      encodeCatalogDeltaCursor({
        ...parsed,
        xid: parsed.xid + 100000n,
      }),
      encodeCatalogDeltaCursor({
        ...parsed,
        revision: parsed.revision + 100000n,
      }),
      encodeCatalogDeltaCursor({
        mode: "bootstrap",
        schemaVersion: parsed.schemaVersion,
        memberKey: parsed.memberKey,
        envFingerprint: parsed.envFingerprint,
        ceilingXid: parsed.xid + 100000n,
        bootstrapMinRetainedRevision: 0n,
        xid: parsed.xid,
        revision: parsed.revision,
      }),
    ];
    for (const futureCursor of futureCursors) {
      expect(parseCatalogDeltaCursor(futureCursor)).not.toBeNull();
      const res = await readSettledCatalogDelta(ctx.db, {
        cursor: futureCursor,
        member: null,
        memberKey: TEST_MEMBER_KEY,
        appOrigin: TEST_ORIGIN,
      });
      expect(res.resetRequired).toBe(true);
      expect(res.items).toEqual([]);
      expect(res.nextCursor).toBeNull();
    }

    // After resetting, a fresh bootstrap + subsequent mutation streams normally.
    const recovered = await readSettledCatalogDelta(ctx.db, {
      cursor: null,
      limit: 50,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(recovered.resetRequired).toBe(false);
    expect(recovered.items).toHaveLength(1);

    await updateProduct(
      ctx.db,
      product.entityId,
      { name: "Synthetic Bounds Item V2" },
      ctx.actor,
    );
    await refreshDocs(ctx.db, [
      { entityKind: "product", entityId: product.entityId },
    ]);
    const followUp = await readSettledCatalogDelta(ctx.db, {
      cursor: recovered.nextCursor,
      limit: 50,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(followUp.resetRequired).toBe(false);
    expect(followUp.items).toHaveLength(1);
    expect(followUp.items[0]).toMatchObject({
      op: "upsert",
      entityId: product.entityId,
      title: "Synthetic Bounds Item V2",
    });
  });

  it("paginates multi-page incremental deltas cleanly under elevated minRetainedRevision", async () => {
    const seedProduct = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Retention Seed" }),
      ctx.actor,
    );
    await refreshDocs(ctx.db, [
      { entityKind: "product", entityId: seedProduct.entityId },
    ]);

    // Elevate minRetainedRevision well above the current sequence value (e.g. +100).
    // Use INSERT ... ON CONFLICT because test setup truncates CatalogDeltaState before each test.
    const maxRevResult = await getDb(ctx.db).execute<{ maxRev: string }>(sql`
      SELECT COALESCE(MAX("catalogRevision"), 0)::text AS "maxRev"
      FROM "SearchDocument"
    `);
    const elevatedMinRetained = BigInt(maxRevResult.rows[0]!.maxRev) + 100n;
    const stateRowId = "default";
    await getDb(ctx.db).execute(sql`
      INSERT INTO "CatalogDeltaState" ("id", "minRetainedRevision")
      VALUES (${stateRowId}, ${elevatedMinRetained.toString()}::bigint)
      ON CONFLICT ("id") DO UPDATE
      SET "minRetainedRevision" = EXCLUDED."minRetainedRevision",
          "updatedAt" = now()
    `);

    const boot = await readSettledCatalogDelta(ctx.db, {
      cursor: null,
      limit: 50,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(boot.resetRequired).toBe(false);
    expect(boot.nextCursor).toBeTruthy();

    // Commit three subsequent writes whose raw catalogRevisions are still below
    // minRetainedRevision, then paginate incrementally with limit: 2.
    const createdIds: string[] = [];
    for (let i = 1; i <= 3; i += 1) {
      const p = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: `Synthetic Elevated Retention Item ${i}` }),
        ctx.actor,
      );
      await refreshDocs(ctx.db, [
        { entityKind: "product", entityId: p.entityId },
      ]);
      createdIds.push(p.entityId);
    }

    const page1 = await readSettledCatalogDelta(ctx.db, {
      cursor: boot.nextCursor,
      limit: 2,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(page1.resetRequired).toBe(false);
    expect(page1.hasMore).toBe(true);
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).toBeTruthy();

    // Prove the first incremental cursor's raw revision is strictly below the
    // elevated retention floor while retainedRevision carries the satisfied floor.
    const parsedPage1 = parseCatalogDeltaCursor(page1.nextCursor!);
    expect(parsedPage1).toMatchObject({
      mode: "incremental",
      retainedRevision: elevatedMinRetained,
    });
    expect(parsedPage1!.revision).toBeLessThan(elevatedMinRetained);

    const page2 = await readSettledCatalogDelta(ctx.db, {
      cursor: page1.nextCursor,
      limit: 2,
      member: null,
      memberKey: TEST_MEMBER_KEY,
      appOrigin: TEST_ORIGIN,
    });
    expect(page2.resetRequired).toBe(false);
    expect(page2.hasMore).toBe(false);
    expect(page2.items).toHaveLength(1);

    const receivedIds = [...page1.items, ...page2.items].map(
      (item) => item.entityId,
    );
    expect(receivedIds.sort()).toEqual([...createdIds].sort());
  });
});
