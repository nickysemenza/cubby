import { entitySchema } from "@cubby/schemas/entity";
import {
  generateShortcode,
  type ShortcodeType,
} from "@cubby/schemas/values/shortcode";
import { eq, sql } from "drizzle-orm";
import { seedBaseWorld } from "tooling/factories/base-world";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { compactEntityKindCounts } from "~/domains/dashboard/server/repo/dashboard";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  applyGroupedDuplicateSettlementReconcile,
  undoGroupedDuplicateSettlementReconcile,
} from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db/database";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { entityIdentity } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { recordMergeRedirects } from "~/server/entity-kernel/repo/entity-identity";
import {
  APP_ENTITY_KIND_COUNT_GUC,
  insertEntityIdentities,
  redirectAndTombstoneEntityIdentities,
  repointEntityMergeRedirects,
  restoreEntityIdentities,
  tombstoneEntityIdentities,
} from "~/server/entity-kernel/repo/entity-identity-writer";
import { findPgError } from "~/server/errors/db-errors";
import { findUnsettledOrdersWithBankDuplicatesDetailed } from "~/server/generic/problems/repo/unsettled-order-duplicates";
import {
  EntityInsertLayer,
  type ShortcodeGeneratorPort,
} from "~/server/generic/shortcode/repo/shortcode-utils";

async function reconcileBaselineCounts(db: Database): Promise<void> {
  await withTransaction(db, async (tx) => {
    await tx.execute(sql`DELETE FROM "EntityKindCountDelta"`);
    await tx.execute(sql`DELETE FROM "EntityKindCount"`);
    await tx.execute(sql`
      INSERT INTO "EntityKindCount" ("kind", "liveCount")
      SELECT "kind", count(*)::int
      FROM "Entity"
      WHERE "deletedAt" IS NULL
      GROUP BY "kind"
    `);
  });
}

async function installC2d1GuardedTriggers(db: Database): Promise<void> {
  await getDb(db).execute(
    sql.raw(`
    CREATE OR REPLACE FUNCTION entity_kind_count_on_insert() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      IF current_setting('${APP_ENTITY_KIND_COUNT_GUC}', true) = 'on' THEN
        RETURN NULL;
      END IF;
      INSERT INTO "EntityKindCountDelta" (kind, delta)
      SELECT kind, count(*)::int
      FROM new_rows
      WHERE "deletedAt" IS NULL
      GROUP BY kind;
      RETURN NULL;
    END $$;

    CREATE OR REPLACE FUNCTION entity_kind_count_on_delete() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      IF current_setting('${APP_ENTITY_KIND_COUNT_GUC}', true) = 'on' THEN
        RETURN NULL;
      END IF;
      INSERT INTO "EntityKindCountDelta" (kind, delta)
      SELECT kind, -count(*)::int
      FROM old_rows
      WHERE "deletedAt" IS NULL
      GROUP BY kind;
      RETURN NULL;
    END $$;

    CREATE OR REPLACE FUNCTION entity_kind_count_on_update() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      IF current_setting('${APP_ENTITY_KIND_COUNT_GUC}', true) = 'on' THEN
        RETURN NULL;
      END IF;
      INSERT INTO "EntityKindCountDelta" (kind, delta)
      SELECT kind, sum(delta)::int
      FROM (
        SELECT kind, -1 AS delta FROM old_rows WHERE "deletedAt" IS NULL
        UNION ALL
        SELECT kind, 1 AS delta FROM new_rows WHERE "deletedAt" IS NULL
      ) changes
      GROUP BY kind
      HAVING sum(delta) <> 0;
      RETURN NULL;
    END $$;

    DROP TRIGGER IF EXISTS "Entity_kind_count_insert" ON "Entity";
    CREATE TRIGGER "Entity_kind_count_insert" AFTER INSERT ON "Entity"
      REFERENCING NEW TABLE AS new_rows
      FOR EACH STATEMENT EXECUTE FUNCTION entity_kind_count_on_insert();

    DROP TRIGGER IF EXISTS "Entity_kind_count_delete" ON "Entity";
    CREATE TRIGGER "Entity_kind_count_delete" AFTER DELETE ON "Entity"
      REFERENCING OLD TABLE AS old_rows
      FOR EACH STATEMENT EXECUTE FUNCTION entity_kind_count_on_delete();

    DROP TRIGGER IF EXISTS "Entity_kind_count_update" ON "Entity";
    CREATE TRIGGER "Entity_kind_count_update" AFTER UPDATE ON "Entity"
      REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
      FOR EACH STATEMENT EXECUTE FUNCTION entity_kind_count_on_update();
  `),
  );
}

async function dropEntityKindCountTriggers(db: Database): Promise<void> {
  await getDb(db).execute(
    sql.raw(`
    DROP TRIGGER IF EXISTS "Entity_kind_count_insert" ON "Entity";
    DROP TRIGGER IF EXISTS "Entity_kind_count_delete" ON "Entity";
    DROP TRIGGER IF EXISTS "Entity_kind_count_update" ON "Entity";
    DROP FUNCTION IF EXISTS entity_kind_count_on_insert();
    DROP FUNCTION IF EXISTS entity_kind_count_on_delete();
    DROP FUNCTION IF EXISTS entity_kind_count_on_update();
  `),
  );
}

async function readKindCountComparison(db: Database) {
  const actualRes = await getDb(db).execute<{ kind: string; live: number }>(sql`
    SELECT "kind", count(*)::int AS live
    FROM "Entity"
    WHERE "deletedAt" IS NULL
    GROUP BY "kind"
  `);
  const trackedRes = await getDb(db).execute<{
    kind: string;
    signedTotal: number;
    clampedTotal: number;
  }>(sql`
    SELECT
      "kind",
      sum(n)::int AS "signedTotal",
      GREATEST(0, sum(n))::int AS "clampedTotal"
    FROM (
      SELECT "kind", "liveCount" AS n FROM "EntityKindCount"
      UNION ALL
      SELECT "kind", "delta" AS n FROM "EntityKindCountDelta"
    ) combined
    GROUP BY "kind"
  `);

  const actual = new Map(actualRes.rows.map((r) => [r.kind, r.live]));
  const signed = new Map(trackedRes.rows.map((r) => [r.kind, r.signedTotal]));
  const clamped = new Map(trackedRes.rows.map((r) => [r.kind, r.clampedTotal]));
  const allKinds = new Set([
    ...actual.keys(),
    ...signed.keys(),
    ...clamped.keys(),
  ]);

  const actualObj: Record<string, number> = {};
  const signedObj: Record<string, number> = {};
  const clampedObj: Record<string, number> = {};
  for (const kind of [...allKinds].sort()) {
    actualObj[kind] = actual.get(kind) ?? 0;
    signedObj[kind] = signed.get(kind) ?? 0;
    clampedObj[kind] = clamped.get(kind) ?? 0;
  }
  return { actualObj, signedObj, clampedObj };
}

async function assertExactEntityKindCountParity(db: Database): Promise<void> {
  const { actualObj, signedObj, clampedObj } =
    await readKindCountComparison(db);
  // Check unsigned AND raw signed totals so an over-decrement below 0 is never
  // hidden by GREATEST(0, ...).
  expect(signedObj).toEqual(actualObj);
  expect(clampedObj).toEqual(actualObj);
}

describe("App-owned EntityKindCountDelta writer (C2d-1 & C2d-2 parity)", () => {
  const ctx = withTestDb();

  it("maintains exact parity under C2d-1 guarded triggers with zero double-counting and preserves predecessor raw-SQL trigger compatibility", async () => {
    await installC2d1GuardedTriggers(ctx.db);
    await reconcileBaselineCounts(ctx.db);
    await assertExactEntityKindCountParity(ctx.db);

    // 1. App-owned writers set GUC='on' so guarded triggers no-op (zero +2/-2 double counting).
    const keeperId = crypto.randomUUID();
    const loserId = crypto.randomUUID();
    const preDeletedId = crypto.randomUUID();
    await insertEntityIdentities(ctx.db, [
      {
        id: keeperId,
        kind: "product",
        shortcode: generateShortcode("product"),
      },
      {
        id: loserId,
        kind: "product",
        shortcode: generateShortcode("product"),
      },
      {
        id: preDeletedId,
        kind: "product",
        shortcode: generateShortcode("product"),
        deletedAt: new Date("2026-01-01T00:00:00.000Z"),
      },
    ]);
    await assertExactEntityKindCountParity(ctx.db);

    // Tombstone + restore + redirect + repoint via app writers.
    await tombstoneEntityIdentities(ctx.db, [loserId], new Date(), {
      pruneSnapshots: false,
    });
    await assertExactEntityKindCountParity(ctx.db);

    await restoreEntityIdentities(ctx.db, [loserId]);
    await assertExactEntityKindCountParity(ctx.db);

    await redirectAndTombstoneEntityIdentities(ctx.db, keeperId, [
      loserId,
      preDeletedId,
    ]);
    await assertExactEntityKindCountParity(ctx.db);

    // 2. Simulated predecessor Worker issuing raw SQL without setting GUC:
    // triggers remain active and maintain exact +1 / -1 / +1 / -1 parity.
    const legacyId = crypto.randomUUID();
    const legacyCode = generateShortcode("vendor");
    const vendorKind = sqlEnumConstant(entitySchema, entitySchema.enum.vendor);
    await getDb(ctx.db).execute(sql`
      INSERT INTO "Entity" ("id", "kind", "shortcode")
      VALUES (${legacyId}::uuid, ${vendorKind}, ${legacyCode})
    `);
    await assertExactEntityKindCountParity(ctx.db);

    await getDb(ctx.db).execute(sql`
      UPDATE "Entity" SET "deletedAt" = now() WHERE "id" = ${legacyId}::uuid
    `);
    await assertExactEntityKindCountParity(ctx.db);

    await getDb(ctx.db).execute(sql`
      UPDATE "Entity" SET "deletedAt" = NULL WHERE "id" = ${legacyId}::uuid
    `);
    await assertExactEntityKindCountParity(ctx.db);

    await getDb(ctx.db).execute(sql`
      DELETE FROM "Entity" WHERE "id" = ${legacyId}::uuid
    `);
    await assertExactEntityKindCountParity(ctx.db);

    const compacted = await compactEntityKindCounts(ctx.db);
    expect(compacted).toBeGreaterThan(0);
    await assertExactEntityKindCountParity(ctx.db);
  });

  it("maintains exact parity with triggers dropped (C2d-2) across inserts, ON CONFLICT DO NOTHING, EntityInsertLayer retries, tombstones, restores, mixed redirects, and repoints", async () => {
    await dropEntityKindCountTriggers(ctx.db);
    await reconcileBaselineCounts(ctx.db);
    await assertExactEntityKindCountParity(ctx.db);

    // 1. Multi-kind insert with live + pre-deleted rows.
    const prod1 = crypto.randomUUID();
    const prod1Code = generateShortcode("product");
    const prod2 = crypto.randomUUID();
    const prod2Code = generateShortcode("product");
    const deadProd = crypto.randomUUID();
    const ven1 = crypto.randomUUID();
    const ven1Code = generateShortcode("vendor");

    const inserted = await insertEntityIdentities(ctx.db, [
      { id: prod1, kind: "product", shortcode: prod1Code },
      { id: prod2, kind: "product", shortcode: prod2Code },
      {
        id: deadProd,
        kind: "product",
        shortcode: generateShortcode("product"),
        deletedAt: new Date("2026-02-01T00:00:00.000Z"),
      },
      { id: ven1, kind: "vendor", shortcode: ven1Code },
    ]);
    expect(inserted).toHaveLength(4);
    await assertExactEntityKindCountParity(ctx.db);

    // 2. Bulk ON CONFLICT DO NOTHING (target: shortcode) with partial conflict + already-deleted row.
    const prod3 = crypto.randomUUID();
    const deadProd2 = crypto.randomUUID();
    const onConflictShortcode = await insertEntityIdentities(
      ctx.db,
      [
        // Conflicts on existing shortcode
        { id: crypto.randomUUID(), kind: "product", shortcode: prod1Code },
        // Succeeds (live)
        {
          id: prod3,
          kind: "product",
          shortcode: generateShortcode("product"),
        },
        // Succeeds (pre-deleted -> 0 delta)
        {
          id: deadProd2,
          kind: "product",
          shortcode: generateShortcode("product"),
          deletedAt: new Date("2026-02-02T00:00:00.000Z"),
        },
      ],
      { onConflictDoNothing: "shortcode" },
    );
    expect(onConflictShortcode.map((r) => r.id).sort()).toEqual(
      [prod3, deadProd2].sort(),
    );
    await assertExactEntityKindCountParity(ctx.db);

    // 3. Bulk ON CONFLICT DO NOTHING (target: id) — idempotent re-insert emits 0 delta.
    const ven2 = crypto.randomUUID();
    const onConflictId = await insertEntityIdentities(
      ctx.db,
      [
        { id: ven1, kind: "vendor", shortcode: ven1Code },
        { id: ven2, kind: "vendor", shortcode: generateShortcode("vendor") },
      ],
      { onConflictDoNothing: "id" },
    );
    expect(onConflictId.map((r) => r.id)).toEqual([ven2]);
    await assertExactEntityKindCountParity(ctx.db);

    // Re-running seedBaseWorld (which uses insertEntityIdentities onConflictDoNothing: "id") is a 0-delta no-op.
    await seedBaseWorld(getDb(ctx.db));
    await assertExactEntityKindCountParity(ctx.db);

    // 4. EntityInsertLayer with forced shortcode collision retry on first attempt.
    let collidedOnce = false;
    const collidingGenerator: ShortcodeGeneratorPort = {
      generate<T extends ShortcodeType>(entity: T) {
        if (entity === "vendor" && !collidedOnce) {
          collidedOnce = true;
          return ven1Code as ReturnType<typeof generateShortcode<T>>;
        }
        return generateShortcode(entity);
      },
    };
    await withTransaction(ctx.db, async (tx) => {
      const layer = new EntityInsertLayer(tx, collidingGenerator);
      const stagedVendors = layer.stage("vendor", [
        { name: "Synthetic Collision Retry Vendor" },
      ]);
      const createdVendors = await layer.insert("vendor", stagedVendors);
      expect(createdVendors).toHaveLength(1);
      expect(createdVendors[0]!.shortcode).not.toBe(ven1Code);
    });
    expect(collidedOnce).toBe(true);
    await assertExactEntityKindCountParity(ctx.db);

    // 5. Tombstone (default pruneSnapshots: true, mixed live + already-deleted + missing ID) & idempotent repeat.
    const tomb1 = await tombstoneEntityIdentities(
      ctx.db,
      [prod2, deadProd, crypto.randomUUID()],
      new Date(),
    );
    expect(tomb1.map((r) => r.id)).toEqual([prod2]);
    await assertExactEntityKindCountParity(ctx.db);

    const tombRepeat = await tombstoneEntityIdentities(
      ctx.db,
      [prod2, deadProd],
      new Date(),
      { pruneSnapshots: false },
    );
    expect(tombRepeat).toEqual([]);
    await assertExactEntityKindCountParity(ctx.db);

    // 6. Restore (mixed live + tombstoned) & idempotent repeat restore.
    const restored1 = await restoreEntityIdentities(ctx.db, [prod1, prod2]);
    expect(restored1.map((r) => r.id)).toEqual([prod2]);
    await assertExactEntityKindCountParity(ctx.db);

    const restoredRepeat = await restoreEntityIdentities(ctx.db, [
      prod1,
      prod2,
    ]);
    expect(restoredRepeat).toEqual([]);
    await assertExactEntityKindCountParity(ctx.db);

    // 7. Mixed live + already-deleted merge redirect + transitive path compression.
    // First redirect deadProd -> prod2 (0 live rows changed since deadProd was already deleted).
    await redirectAndTombstoneEntityIdentities(ctx.db, prod2, [deadProd]);
    await assertExactEntityKindCountParity(ctx.db);

    // Now merge live prod2 -> prod1 via recordMergeRedirects. This updates BOTH live prod2
    // (live -> deleted, -1) AND already-deleted transitive redirect deadProd (stays deleted, 0 delta!).
    const redirected = await withTransaction(ctx.db, (tx) =>
      recordMergeRedirects(tx, prod1, [prod2]),
    );
    expect(redirected.map((r) => r.id).sort()).toEqual(
      [prod2, deadProd].sort(),
    );
    const [deadAfter] = await getDb(ctx.db)
      .select({ mergedIntoId: entityIdentity.mergedIntoId })
      .from(entityIdentity)
      .where(eq(entityIdentity.id, deadProd));
    expect(deadAfter?.mergedIntoId).toBe(prod1);
    await assertExactEntityKindCountParity(ctx.db);

    // 8. Redirect-only repoint (0 delta) + restore with clearMergedIntoId (+1 delta).
    await restoreEntityIdentities(ctx.db, [prod2], { clearMergedIntoId: true });
    await assertExactEntityKindCountParity(ctx.db);

    const repointed = await repointEntityMergeRedirects(
      ctx.db,
      [deadProd],
      prod2,
    );
    expect(repointed.map((r) => r.id)).toEqual([deadProd]);
    const [deadRepointed] = await getDb(ctx.db)
      .select({
        mergedIntoId: entityIdentity.mergedIntoId,
        deletedAt: entityIdentity.deletedAt,
      })
      .from(entityIdentity)
      .where(eq(entityIdentity.id, deadProd));
    expect(deadRepointed?.mergedIntoId).toBe(prod2);
    expect(deadRepointed?.deletedAt).not.toBeNull();
    await assertExactEntityKindCountParity(ctx.db);

    // Repointing a live row must be rejected by Entity_merged_is_deleted_check with zero drift.
    let repointLiveError: unknown;
    try {
      await repointEntityMergeRedirects(ctx.db, [prod3], prod1);
    } catch (error) {
      repointLiveError = error;
    }
    const repointPgError = findPgError(repointLiveError);
    expect(repointPgError?.code).toBe("23514");
    expect(repointPgError?.constraint).toBe("Entity_merged_is_deleted_check");
    await assertExactEntityKindCountParity(ctx.db);
  });

  it("stays exact under concurrent multi-kind writes and concurrent compactEntityKindCounts with triggers dropped", async () => {
    await dropEntityKindCountTriggers(ctx.db);
    await reconcileBaselineCounts(ctx.db);
    await assertExactEntityKindCountParity(ctx.db);

    const kinds: readonly ShortcodeType[] = [
      "product",
      "vendor",
      "location",
      "purchase",
      "expense",
    ];

    const workers = Array.from({ length: 12 }, async (_, workerIdx) => {
      const kindA = kinds[workerIdx % kinds.length]!;
      const kindB = kinds[(workerIdx + 2) % kinds.length]!;
      const idA = crypto.randomUUID();
      const idB = crypto.randomUUID();
      const idC = crypto.randomUUID();

      await insertEntityIdentities(ctx.db, [
        { id: idA, kind: kindA, shortcode: generateShortcode(kindA) },
        { id: idB, kind: kindB, shortcode: generateShortcode(kindB) },
        { id: idC, kind: kindA, shortcode: generateShortcode(kindA) },
      ]);
      await tombstoneEntityIdentities(ctx.db, [idB], new Date(), {
        pruneSnapshots: false,
      });
      if (workerIdx % 2 === 0) {
        await restoreEntityIdentities(ctx.db, [idB]);
      }
      await redirectAndTombstoneEntityIdentities(ctx.db, idA, [idC]);
    });

    const compactors = Array.from({ length: 4 }, async () => {
      await compactEntityKindCounts(ctx.db);
      await compactEntityKindCounts(ctx.db);
    });

    await Promise.all([...workers, ...compactors]);
    await assertExactEntityKindCountParity(ctx.db);

    // Race tombstoneEntityIdentities vs redirectAndTombstoneEntityIdentities on the SAME live rows
    // to prove FOR UPDATE OF e + EPQ never double-decrements a row.
    const keeperId = crypto.randomUUID();
    const racedIds = Array.from({ length: 8 }, () => crypto.randomUUID());
    await insertEntityIdentities(ctx.db, [
      {
        id: keeperId,
        kind: "product",
        shortcode: generateShortcode("product"),
      },
      ...racedIds.map((id) => ({
        id,
        kind: "product" as const,
        shortcode: generateShortcode("product"),
      })),
    ]);
    await Promise.all(
      racedIds.flatMap((id) => [
        tombstoneEntityIdentities(ctx.db, [id], new Date(), {
          pruneSnapshots: false,
        }),
        redirectAndTombstoneEntityIdentities(ctx.db, keeperId, [id]),
      ]),
    );
    await assertExactEntityKindCountParity(ctx.db);

    const finalCompacted = await compactEntityKindCounts(ctx.db);
    expect(finalCompacted).toBeGreaterThanOrEqual(0);
    const comparison = await readKindCountComparison(ctx.db);
    expect(comparison.signedObj).toEqual(comparison.actualObj);
  });

  it("keeps exact EntityKindCount parity across grouped purchase fold with transitive redirect and undo (triggers dropped)", async () => {
    await dropEntityKindCountTriggers(ctx.db);
    await reconcileBaselineCounts(ctx.db);
    await assertExactEntityKindCountParity(ctx.db);

    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic C2d Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const account = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic C2d Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: member.id,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic C2d Fold Vendor",
    });

    const [order] = await createPurchaseEventRecords(ctx.db, "purchase", [
      {
        vendorId: vendor.id,
        date: "2026-11-22",
        statedTotal: 5400n,
        orderId: "SYNTH-C2D-ORDER-1",
        purchaserOverrideId: member.id,
        itemizationExpectation: "required",
      },
    ]);
    await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: order!.id,
        name: "Synthetic C2d Item",
        date: "2026-11-22",
        cost: 5400n,
        costType: "materials",
        trade: "other",
        economicRole: "vendor",
        lineBasis: "item_line",
        lineKind: "principal",
      },
    ]);

    const bankTx = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      merchant: vendor.name,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-11-23",
      postedDate: "2026-11-23",
      amount: 5400n,
    });
    const [lump] = await createPurchaseEventRecords(ctx.db, "purchase", [
      {
        vendorId: vendor.id,
        date: "2026-11-23",
        statedTotal: null,
        orderId: null,
        purchaserOverrideId: member.id,
        itemizationExpectation: "required",
      },
    ]);
    await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: lump!.id,
        name: vendor.name,
        date: "2026-11-23",
        cost: 5400n,
        costType: "materials",
        trade: "other",
        economicRole: "vendor",
        lineBasis: "allocation",
        lineKind: "principal",
        bookingTransactionCode: bankTx.shortcode,
      },
    ]);
    await createPurchaseEventRecords(ctx.db, "FinancialTransactionAllocation", [
      {
        transactionId: bankTx.id,
        purchaseId: lump!.id,
        amountMinor: 5400n,
        confirmsMerchant: false,
      },
    ]);

    // Seed an older already-deleted transitive purchase redirect pointing at `lump`.
    const priorMergedPurchaseId = crypto.randomUUID();
    await insertEntityIdentities(ctx.db, [
      {
        id: priorMergedPurchaseId,
        kind: "purchase",
        shortcode: generateShortcode("purchase"),
        deletedAt: new Date("2026-11-20T00:00:00.000Z"),
        mergedIntoId: lump!.id,
      },
    ]);
    await assertExactEntityKindCountParity(ctx.db);

    const [group] = await findUnsettledOrdersWithBankDuplicatesDetailed(
      ctx.db,
      { orderPurchaseId: order!.id },
    );
    expect(group).toBeDefined();

    // Fold bank lump into order (retires lump purchase + lump expense, path-compresses prior redirect).
    const reconciled = await applyGroupedDuplicateSettlementReconcile(
      ctx.db,
      ctx.actor,
      {
        orderPurchaseId: order!.id,
        candidateKey: group!.item.candidates[0]!.candidateKey,
        expectedReviewDigest: group!.item.reviewDigest,
      },
    );
    await assertExactEntityKindCountParity(ctx.db);

    const [priorAfterFold] = await getDb(ctx.db)
      .select({ mergedIntoId: entityIdentity.mergedIntoId })
      .from(entityIdentity)
      .where(eq(entityIdentity.id, priorMergedPurchaseId));
    expect(priorAfterFold?.mergedIntoId).toBe(order!.id);

    // Undo fold (restores lump purchase + expense, repoints transitive redirect back to lump).
    const undone = await undoGroupedDuplicateSettlementReconcile(
      ctx.db,
      ctx.actor,
      {
        orderPurchaseId: order!.id,
        reconcileId: reconciled.reconcileId,
      },
    );
    expect(undone.replayed).toBe(false);
    await assertExactEntityKindCountParity(ctx.db);

    const [priorAfterUndo] = await getDb(ctx.db)
      .select({ mergedIntoId: entityIdentity.mergedIntoId })
      .from(entityIdentity)
      .where(eq(entityIdentity.id, priorMergedPurchaseId));
    expect(priorAfterUndo?.mergedIntoId).toBe(lump!.id);

    // Idempotent undo replay leaves counts untouched.
    const replayed = await undoGroupedDuplicateSettlementReconcile(
      ctx.db,
      ctx.actor,
      {
        orderPurchaseId: order!.id,
        reconcileId: reconciled.reconcileId,
      },
    );
    expect(replayed.replayed).toBe(true);
    await assertExactEntityKindCountParity(ctx.db);

    await compactEntityKindCounts(ctx.db);
    await assertExactEntityKindCountParity(ctx.db);
  });
});
