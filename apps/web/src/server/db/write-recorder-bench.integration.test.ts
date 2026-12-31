import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";
import {
  writeRecorderDdl,
  writeRecorderTriggerDdl,
} from "tooling/db-ddl/write-recorder-ddl";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { mergeVendors } from "~/domains/vendor/server/repo/vendor";
import {
  getDb,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { expense, purchase } from "~/server/db/schema";
import { undoWriteReceipt, withWriteReceipt } from "~/server/db/write-recorder";
import { readReceiptStats } from "~/server/db/write-recorder-oracle.test-helper";
import { insertPayloadsWithIdentities } from "~/server/entity-kernel/repo/entity-identity-writer";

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

describe("write recorder spike: overhead and 1000-purchase benchmarks", () => {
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

    // Install receipt tables, function, and triggers.
    await getDb(ctx.db).execute(sql.raw(writeRecorderDdl()));

    const enableExpenseTrigger = () =>
      getDb(ctx.db).execute(
        sql.raw(
          writeRecorderTriggerDdl({ table: "Expense", pkColumns: ["id"] }),
        ),
      );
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

    // Benchmark 1: Real-world production config (derived_capture ON, write_receipt OFF).
    const normalWith: number[] = [];
    const normalWithout: number[] = [];
    // Benchmark 2: Pure trigger-dispatch isolation (derived_capture OFF, write_receipt OFF).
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

    const normalPairedPcts = normalWith.map(
      (w, idx) => ((w - normalWithout[idx]!) / normalWithout[idx]!) * 100,
    );
    const isolatedPairedPcts = isolatedWith.map(
      (w, idx) => ((w - isolatedWithout[idx]!) / isolatedWithout[idx]!) * 100,
    );

    // Also capture Postgres EXPLAIN (ANALYZE, FORMAT JSON) for exact server-side trigger timing
    // on 10,000 rows with write_receipt OFF vs ON.
    await enableExpenseTrigger();
    await vacuumExpense();
    const explainOff = await withTransaction(ctx.db, async (tx) => {
      await tx.execute(
        sql`SELECT set_config('cubby.derived_capture', ${"off"}, true)`,
      );
      const { rows } = await tx.execute<{ "QUERY PLAN": unknown }>(sql`
        EXPLAIN (ANALYZE, FORMAT JSON)
        UPDATE "Expense" SET "notes" = 'explain-off' WHERE "purchaseId" = ${pur.entityId}::uuid
      `);
      return rows[0]!["QUERY PLAN"];
    });
    await disableExpenseTrigger();
    await vacuumExpense();
    const explainNoTrigger = await withTransaction(ctx.db, async (tx) => {
      await tx.execute(
        sql`SELECT set_config('cubby.derived_capture', ${"off"}, true)`,
      );
      const { rows } = await tx.execute<{ "QUERY PLAN": unknown }>(sql`
        EXPLAIN (ANALYZE, FORMAT JSON)
        UPDATE "Expense" SET "notes" = 'explain-none' WHERE "purchaseId" = ${pur.entityId}::uuid
      `);
      return rows[0]!["QUERY PLAN"];
    });

    console.log(
      "[SPIKE:bench-overhead]",
      JSON.stringify({
        rowCount: ROW_COUNT,
        rounds: ROUNDS,
        normalDerivedCaptureOn: {
          withTriggersMs: nWith,
          withoutTriggersMs: nWithout,
          medianOverheadPct: normalMedianOverheadPct,
          meanOverheadPct: normalMeanOverheadPct,
          pairedDeltaPct: stats(normalPairedPcts),
        },
        isolatedDerivedCaptureOff: {
          withTriggersMs: iWith,
          withoutTriggersMs: iWithout,
          medianOverheadPct: isolatedMedianOverheadPct,
          meanOverheadPct: isolatedMeanOverheadPct,
          pairedDeltaPct: stats(isolatedPairedPcts),
        },
        explainOff: (explainOff as Array<Record<string, unknown>>)[0],
        explainNoTrigger: (
          explainNoTrigger as Array<Record<string, unknown>>
        )[0],
      }),
    );

    expect(normalWith).toHaveLength(ROUNDS);
    expect(normalWithout).toHaveLength(ROUNDS);
  });

  it("measures receipt size and merge/undo time for a synthetic store with 1,000 Purchases", async () => {
    const PURCHASE_COUNT = 1_000;
    await getDb(ctx.db).execute(sql.raw(writeRecorderDdl()));

    const keeper = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Mega Store Keeper",
    });
    const loser = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Mega Store Loser",
      website: "https://mega-loser.example",
    });

    // Seed 1,000 Purchases + 1,000 Expenses under loser.
    await withTransaction(ctx.db, async (tx) => {
      await tx.execute(
        sql`SELECT set_config('cubby.derived_capture', ${"off"}, true)`,
      );
      const purchaseBatch = Array.from({ length: PURCHASE_COUNT }, (_, i) => ({
        vendorId: loser.entityId,
        date: "2026-08-15",
        orderId: `SYN-MEGA-${String(i).padStart(4, "0")}`,
        statedTotal: BigInt(1000 + i),
        notes: `Synthetic order #${i}`,
      }));
      const createdPurchases = await insertPayloadsWithIdentities(
        tx,
        purchase,
        "purchase",
        purchaseBatch,
      );
      const expenseBatch = createdPurchases.map((p, i) => ({
        purchaseId: p.id,
        name: `Synthetic item #${i}`,
        cost: BigInt(1000 + i),
        date: "2026-08-15",
        costType: "materials" as const,
        trade: "other" as const,
        lineKind: "principal" as const,
      }));
      await insertPayloadsWithIdentities(tx, expense, "expense", expenseBatch);
    });

    // 1. Merge WITH write recorder ON.
    const mergeOnStart = performance.now();
    const { receiptId, value: merged } = await withTransactionDatabase(
      ctx.db,
      (txDb) =>
        withWriteReceipt(txDb, () =>
          mergeVendors(
            txDb,
            {
              keepId: parseShortcodeFor("vendor", keeper.output.id),
              mergeIds: [parseShortcodeFor("vendor", loser.output.id)],
            },
            ctx.actor,
          ),
        ),
    );
    const mergeWithRecorderMs = performance.now() - mergeOnStart;
    expect(merged.mergeSummary.purchasesRepointed).toBe(PURCHASE_COUNT);

    const receiptStats = await readReceiptStats(ctx.db, receiptId);
    const { rows: sizeRows } = await getDb(ctx.db).execute<{
      tableBytes: string;
    }>(
      sql`SELECT pg_total_relation_size('"WriteReceiptEntry"')::text AS "tableBytes"`,
    );
    const receiptRelationBytes = Number(sizeRows[0]?.tableBytes ?? 0);

    // 2. Undo the 1,000-Purchase vendor merge.
    const undoStart = performance.now();
    const undoResult = await withTransaction(ctx.db, (tx) =>
      undoWriteReceipt(tx, receiptId),
    );
    const undoMs = performance.now() - undoStart;

    // Verify all 1,000 Purchases are back on loser.
    const { rows: restoredRows } = await getDb(ctx.db).execute<{ n: string }>(
      sql`SELECT count(*)::text AS n FROM "Purchase" WHERE "vendorId" = ${loser.entityId}::uuid AND "deletedAt" IS NULL`,
    );
    expect(Number(restoredRows[0]?.n)).toBe(PURCHASE_COUNT);

    // 3. Re-run the same merge WITHOUT recorder (triggers still attached, setting OFF) for baseline comparison.
    const mergeOffStart = performance.now();
    const mergedAgain = await mergeVendors(
      ctx.db,
      {
        keepId: parseShortcodeFor("vendor", keeper.output.id),
        mergeIds: [parseShortcodeFor("vendor", loser.output.id)],
      },
      ctx.actor,
    );
    const mergeWithoutRecorderMs = performance.now() - mergeOffStart;
    expect(mergedAgain.mergeSummary.purchasesRepointed).toBe(PURCHASE_COUNT);

    console.log(
      "[SPIKE:bench-1000-purchases]",
      JSON.stringify({
        purchaseCount: PURCHASE_COUNT,
        mergeWithRecorderMs: Number(mergeWithRecorderMs.toFixed(1)),
        mergeWithoutRecorderMs: Number(mergeWithoutRecorderMs.toFixed(1)),
        undoMs: Number(undoMs.toFixed(1)),
        rawEntries: receiptStats.rawEntryCount,
        restoredRows: undoResult.restoredRows,
        tablesRecorded: receiptStats.tablesRecorded,
        payloadBytes: receiptStats.payloadBytes,
        payloadKB: Number((receiptStats.payloadBytes / 1024).toFixed(1)),
        receiptRelationBytes,
        receiptRelationKB: Number((receiptRelationBytes / 1024).toFixed(1)),
      }),
    );
  });
});
