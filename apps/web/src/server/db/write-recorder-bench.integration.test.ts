import { sql } from "drizzle-orm";
import { writeRecorderTriggerDdl } from "tooling/db-ddl/write-recorder-ddl";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { mergeVendors } from "~/domains/vendor/server/repo/vendor";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { expense, purchase } from "~/server/db/schema";
import { resetWriteRecorderTriggerCache } from "~/server/db/write-recorder";
import { writeRecorderTableRoster } from "~/server/db/write-recorder-tables";
import { insertPayloadsWithIdentities } from "~/server/entity-kernel/repo/entity-identity-writer";
import {
  runLatestUndoableMerge,
  runUndoMerge,
} from "~/server/generic/merge/operations/merge-undo.server";
import { readReceiptStats } from "~/server/generic/merge/operations/write-recorder-oracle.fixtures";

function stats(samples: readonly number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  const median =
    sorted.length % 2 === 1
      ? sorted[(sorted.length - 1) / 2]!
      : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2;
  return {
    min: Number(sorted[0]!.toFixed(2)),
    median: Number(median.toFixed(2)),
    mean: Number(mean.toFixed(2)),
    max: Number(sorted[sorted.length - 1]!.toFixed(2)),
  };
}

describe("write recorder: off-state overhead and 1,000-purchase benchmarks", () => {
  const ctx = withTestDb();

  it("measures bulk-update overhead with setting OFF (interleaved with vs without triggers)", async () => {
    const ROW_COUNT = 10_000;
    const ROUNDS = 10;

    const vendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Bench Store",
    });
    const pur = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2026-08-01",
    });

    // Seed 10,000 Expense rows in chunks of 2,000.
    await withTransaction(ctx.db, async (tx) => {
      await tx.execute(
        sql`SELECT set_config('cubby.derived_capture', ${"off"}, true)`,
      );
      for (let chunk = 0; chunk < ROW_COUNT; chunk += 2000) {
        const batch = Array.from({ length: 2000 }, (_, i) => ({
          purchaseId: pur.entityId,
          name: `Synthetic line ${chunk + i}`,
          cost: 100n,
          date: "2026-08-01",
          costType: "materials" as const,
          trade: "other" as const,
          lineKind: "principal" as const,
          notes: "seed",
        }));
        await insertPayloadsWithIdentities(tx, expense, "expense", batch);
      }
    });

    const expenseSpec = writeRecorderTableRoster().get("Expense")!;
    const enableExpenseTrigger = () =>
      getDb(ctx.db).execute(sql.raw(writeRecorderTriggerDdl(expenseSpec)));
    const disableExpenseTrigger = () =>
      getDb(ctx.db).execute(
        sql.raw(`DROP TRIGGER IF EXISTS "Expense_write_record" ON "Expense";`),
      );
    const vacuumExpense = () =>
      getDb(ctx.db).execute(sql.raw(`VACUUM "Expense"`));

    const runBulkUpdate = async (label: string, derivedOff: boolean) => {
      const started = performance.now();
      await withTransaction(ctx.db, async (tx) => {
        if (derivedOff) {
          await tx.execute(
            sql`SELECT set_config('cubby.derived_capture', ${"off"}, true)`,
          );
        }
        await tx.execute(sql`
          UPDATE "Expense"
          SET "notes" = ${label}
          WHERE "purchaseId" = ${pur.entityId}::uuid
        `);
      });
      return performance.now() - started;
    };

    // Warmup both modes so shared buffers & query plans are hot.
    await runBulkUpdate("warmup-on", false);
    await disableExpenseTrigger();
    await runBulkUpdate("warmup-off", false);
    await vacuumExpense();

    const normalWith: number[] = [];
    const normalWithout: number[] = [];
    const isolatedWith: number[] = [];
    const isolatedWithout: number[] = [];

    for (let round = 0; round < ROUNDS; round++) {
      const withFirst = round % 2 === 0;
      if (withFirst) {
        await enableExpenseTrigger();
        normalWith.push(await runBulkUpdate(`n-on-${round}`, false));
        await vacuumExpense();
        isolatedWith.push(await runBulkUpdate(`i-on-${round}`, true));
        await vacuumExpense();

        await disableExpenseTrigger();
        normalWithout.push(await runBulkUpdate(`n-off-${round}`, false));
        await vacuumExpense();
        isolatedWithout.push(await runBulkUpdate(`i-off-${round}`, true));
        await vacuumExpense();
      } else {
        await disableExpenseTrigger();
        normalWithout.push(await runBulkUpdate(`n-off-${round}`, false));
        await vacuumExpense();
        isolatedWithout.push(await runBulkUpdate(`i-off-${round}`, true));
        await vacuumExpense();

        await enableExpenseTrigger();
        normalWith.push(await runBulkUpdate(`n-on-${round}`, false));
        await vacuumExpense();
        isolatedWith.push(await runBulkUpdate(`i-on-${round}`, true));
        await vacuumExpense();
      }
    }

    const nWith = stats(normalWith);
    const nWithout = stats(normalWithout);
    const iWith = stats(isolatedWith);
    const iWithout = stats(isolatedWithout);

    const normalMedianOverheadPct = Number(
      (((nWith.median - nWithout.median) / nWithout.median) * 100).toFixed(2),
    );
    const normalMeanOverheadPct = Number(
      (((nWith.mean - nWithout.mean) / nWithout.mean) * 100).toFixed(2),
    );
    const isolatedMedianOverheadPct = Number(
      (((iWith.median - iWithout.median) / iWithout.median) * 100).toFixed(2),
    );
    const isolatedMeanOverheadPct = Number(
      (((iWith.mean - iWithout.mean) / iWithout.mean) * 100).toFixed(2),
    );

    console.log(
      "[PROD:bench-overhead]",
      JSON.stringify({
        rowCount: ROW_COUNT,
        rounds: ROUNDS,
        normalDerivedCaptureOn: {
          withTriggersMs: nWith,
          withoutTriggersMs: nWithout,
          medianOverheadPct: normalMedianOverheadPct,
          meanOverheadPct: normalMeanOverheadPct,
        },
        isolatedDerivedCaptureOff: {
          withTriggersMs: iWith,
          withoutTriggersMs: iWithout,
          medianOverheadPct: isolatedMedianOverheadPct,
          meanOverheadPct: isolatedMeanOverheadPct,
        },
      }),
    );

    await enableExpenseTrigger();
    resetWriteRecorderTriggerCache();

    expect(normalWith).toHaveLength(ROUNDS);
    expect(normalWithout).toHaveLength(ROUNDS);
  });

  it("measures changed-column receipt size and merge/undo time for a synthetic store with 1,000 Purchases", async () => {
    const PURCHASE_COUNT = 1_000;

    const keeper = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Mega Store Keeper",
    });
    const loser = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Mega Store Loser",
      website: "https://mega-loser.example",
    });

    await withTransaction(ctx.db, async (tx) => {
      await tx.execute(
        sql`SELECT set_config('cubby.derived_capture', ${"off"}, true)`,
      );
      const purchaseBatch = Array.from({ length: PURCHASE_COUNT }, (_, i) => ({
        vendorId: loser.entityId,
        date: "2026-08-15",
        orderId: `SYN-MEGA-${String(i).padStart(4, "0")}`,
        statedTotal: BigInt(1000 + i),
        notes: `Synthetic order ${i}`,
      }));
      const insertedPurchases = await insertPayloadsWithIdentities(
        tx,
        purchase,
        "purchase",
        purchaseBatch,
      );
      const expenseBatch = insertedPurchases.map((p, i) => ({
        purchaseId: p.id,
        name: `Synthetic item ${i}`,
        cost: BigInt(1000 + i),
        date: "2026-08-15",
        costType: "materials" as const,
        trade: "other" as const,
        lineKind: "principal" as const,
      }));
      await insertPayloadsWithIdentities(tx, expense, "expense", expenseBatch);
    });

    const mergeStart = performance.now();
    const merged = await mergeVendors(
      ctx.db,
      { keepId: keeper.output.id, mergeIds: [loser.output.id] },
      ctx.actor,
    );
    const mergeMs = Number((performance.now() - mergeStart).toFixed(2));
    expect(merged.mergeSummary.purchasesRepointed).toBe(PURCHASE_COUNT);

    const inspection = await runLatestUndoableMerge(ctx.db, {
      id: keeper.output.id,
    });
    expect(inspection.status).toBe("undoable");
    const receiptId =
      inspection.status === "undoable" ? inspection.receiptId : "";
    const receiptStats = await readReceiptStats(ctx.db, receiptId);

    const undoStart = performance.now();
    const undone = await runUndoMerge(
      ctx.db,
      { id: keeper.output.id, receiptId },
      ctx.actor,
    );
    const undoMs = Number((performance.now() - undoStart).toFixed(2));
    expect(undone.status).toBe("undone");

    const { rows: restoredCount } = await getDb(ctx.db).execute<{ n: string }>(
      sql`SELECT count(*)::text AS n FROM "Purchase" WHERE "vendorId" = ${loser.entityId}::uuid AND "deletedAt" IS NULL`,
    );
    expect(Number(restoredCount[0]?.n)).toBe(PURCHASE_COUNT);

    console.log(
      "[PROD:bench-1000-purchases]",
      JSON.stringify({
        purchaseCount: PURCHASE_COUNT,
        mergeMs,
        undoMs,
        rawEntryCount: receiptStats.rawEntryCount,
        payloadBytes: receiptStats.payloadBytes,
        payloadKiB: Number((receiptStats.payloadBytes / 1024).toFixed(1)),
        tablesRecorded: receiptStats.tablesRecorded,
      }),
    );
  });
});
