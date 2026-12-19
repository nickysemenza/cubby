import { entitySchema } from "@cubby/schemas/entity";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import {
  DERIVED_BROAD_ENTITY_ID,
  derivedWriteOpSchema,
} from "~/server/db/derived-write-schema";
import { unwrapDb } from "~/server/db/helpers/core";
import {
  coachingReplayState,
  mealFoodEntry,
  mealRecipe,
} from "~/server/db/schema";
import {
  derivedSink,
  isDerivedSink,
} from "~/server/generic/derived/repo/compute";
import { loadStoredDerived } from "~/server/generic/derived/repo/read";
import {
  readCapturedWrites,
  requestDerivedRefresh,
  requestTargetSweep,
  withoutDerivedCapture,
} from "~/server/generic/derived/repo/write-capture";
import { drainDerivedWrites } from "~/server/generic/derived/service/drain";
import { readDerivedRecomputeStatus } from "~/server/generic/derived/service/recompute-status";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import { runDerivedDrainObligations } from "~/server/workflows/background-tasks/dispatch-v4";
import { derivedComputes } from "~/server/workflows/derived-computes";

describe("derived source-revision fencing, durable obligations & freshness", () => {
  const ctx = withTestDb("mcp");
  let queue: ReturnType<typeof captureBackgroundQueue>;

  const testComputes = {
    ...derivedComputes,
    "product.conversionCoverage": derivedSink({
      prepare: async () => null,
      publish: async () => {},
    }),
    "product.food": async () => new Map(),
    "recipe.totals": derivedSink({
      prepare: async () => null,
      publish: async () => {},
    }),
  };

  beforeEach(() => {
    queue = captureBackgroundQueue();
  });

  afterEach(() => {
    queue.restore();
  });

  const project = (suffix: string, costEstimate = 100) =>
    insertFieldsFixture(ctx.db, "project", {
      name: "Synthetic " + suffix,
      costEstimate,
    });

  const drainAll = async () => {
    for (let page = 0; page < 20; page++) {
      if (!(await drainDerivedWrites(ctx.db, testComputes)).more) break;
    }
    queue.messages.length = 0;
  };

  const readEstimate = async (id: string) => {
    const publication = (
      await loadStoredDerived(ctx.db, "project", [id], ["rollups"])
    )
      .get(id)
      ?.get("rollups");
    const { rows } = await unwrapDb(ctx.db).execute<{
      estimate: number | null;
    }>(
      sql`SELECT (rollups #>> '{rollup,subtree,costEstimate}')::int AS estimate
        FROM "ProjectReadSnapshot" WHERE "entityId" = ${id}::uuid`,
    );
    return { estimate: rows[0]?.estimate ?? null, stale: publication?.stale };
  };

  const readSearchTitle = async (entityId: string) => {
    const { rows } = await unwrapDb(ctx.db).execute<{ title: string | null }>(
      sql`SELECT title FROM "SearchDocument"
        WHERE "entityKind" = ${entitySchema.enum.project} AND "entityId" = ${entityId}::uuid`,
    );
    return rows[0]?.title ?? null;
  };

  const updateProjectCost = (id: string, estimate: number) =>
    unwrapDb(ctx.db).execute(
      sql`UPDATE "Project" SET "costEstimate" = ${estimate} WHERE id = ${id}::uuid`,
    );

  it("fences obsolete v1 snapshot publication when a newer entity write v2 commits before publish under a valid lease", async () => {
    const item = await project("fence entity");
    await drainAll();
    expect(await readEstimate(item.id)).toEqual({
      estimate: 100,
      stale: false,
    });

    const baseCompute = derivedComputes["project.rollups"];
    if (typeof baseCompute !== "function")
      throw new Error("Expected project.rollups compute");

    const computedV1 = Promise.withResolvers<void>();
    const releaseV1 = Promise.withResolvers<void>();

    // Commit v1 write (costEstimate = 200).
    await updateProjectCost(item.id, 200);
    const v1Rows = (await readCapturedWrites(ctx.db, 100)).filter(
      (row) => row.table === "Project" && row.entityId === item.id,
    );
    expect(v1Rows).toHaveLength(1);
    const v1Version = BigInt(v1Rows[0]!.version);

    const drainV1 = drainDerivedWrites(ctx.db, {
      ...testComputes,
      "project.rollups": async (db, ids) => {
        const result = await baseCompute(db, ids);
        computedV1.resolve();
        await releaseV1.promise;
        return result;
      },
    });

    let outcomeV1: Awaited<ReturnType<typeof drainDerivedWrites>>;
    try {
      await Promise.race([
        computedV1.promise,
        drainV1.then(() => {
          throw new Error("Drain finished before project.rollups paused");
        }),
      ]);

      // Commit v2 write while Drain 1's lease is STILL VALID.
      await updateProjectCost(item.id, 300);
      const v2Rows = (await readCapturedWrites(ctx.db, 100)).filter(
        (row) => row.table === "Project" && row.entityId === item.id,
      );
      expect(v2Rows).toHaveLength(1);
      expect(BigInt(v2Rows[0]!.version)).toBeGreaterThan(v1Version);
    } finally {
      releaseV1.resolve();
      outcomeV1 = await drainV1;
    }

    // Drain 1 must have fenced project.rollups and NOT published obsolete 200 (even before v2 drains!).
    expect(outcomeV1.skipped).toBe(false);
    expect(outcomeV1.fenced).toContain("project.rollups");
    expect(outcomeV1.more).toBe(true);
    expect(await readEstimate(item.id)).toEqual({
      estimate: 100,
      stale: true,
    });

    // Now v2 drains and publishes the current 300 value cleanly.
    const outcomeV2 = await drainDerivedWrites(ctx.db, testComputes);
    expect(outcomeV2.skipped).toBe(false);
    expect(outcomeV2.fenced).toEqual([]);
    expect(outcomeV2.more).toBe(false);
    expect(await readEstimate(item.id)).toEqual({
      estimate: 300,
      stale: false,
    });
    expect(await readCapturedWrites(ctx.db, 100)).toEqual([]);
  });

  it("fences obsolete custom sink publication when a newer source revision commits before publish", async () => {
    const item = await project("Alpha Sink");
    await drainAll();
    expect(await readSearchTitle(item.id)).toBe("Synthetic Alpha Sink");

    const baseSearchSink = derivedComputes["search.project"];
    if (!baseSearchSink || !isDerivedSink(baseSearchSink))
      throw new Error("Expected search.project sink");

    const preparedV1 = Promise.withResolvers<void>();
    const releaseV1 = Promise.withResolvers<void>();
    let sinkPublishCalls = 0;

    await unwrapDb(ctx.db).execute(
      sql`UPDATE "Project" SET name = 'Synthetic Beta Sink' WHERE id = ${item.id}::uuid`,
    );

    const drainV1 = drainDerivedWrites(ctx.db, {
      ...testComputes,
      "search.project": derivedSink({
        preparationBatchSize: baseSearchSink.preparationBatchSize,
        prepare: async (db, ids) => {
          const prepared = await baseSearchSink.prepare(db, ids);
          preparedV1.resolve();
          await releaseV1.promise;
          return prepared;
        },
        publish: async (tx, ids, prepared, followUpLimit) => {
          sinkPublishCalls += 1;
          return baseSearchSink.publish(tx, ids, prepared, followUpLimit);
        },
      }),
    });

    let outcomeV1: Awaited<ReturnType<typeof drainDerivedWrites>>;
    try {
      await Promise.race([
        preparedV1.promise,
        drainV1.then(() => {
          throw new Error("Drain finished before search.project paused");
        }),
      ]);

      await unwrapDb(ctx.db).execute(
        sql`UPDATE "Project" SET name = 'Synthetic Gamma Sink' WHERE id = ${item.id}::uuid`,
      );
    } finally {
      releaseV1.resolve();
      outcomeV1 = await drainV1;
    }

    // Obsolete v1 ("Synthetic Beta Sink") must NEVER be published by the sink.
    expect(outcomeV1.fenced).toContain("project.searchDocument");
    expect(sinkPublishCalls).toBe(0);
    expect(await readSearchTitle(item.id)).toBe("Synthetic Alpha Sink");

    // Next drain publishes the current v2 ("Synthetic Gamma Sink").
    await drainDerivedWrites(ctx.db, testComputes);
    expect(await readSearchTitle(item.id)).toBe("Synthetic Gamma Sink");
  });

  it("fences obsolete publication when a table-wide broad sentinel arrives while compute is in flight", async () => {
    const item = await project("fence broad");
    await drainAll();
    expect(await readEstimate(item.id)).toEqual({
      estimate: 100,
      stale: false,
    });

    const baseCompute = derivedComputes["project.rollups"];
    if (typeof baseCompute !== "function")
      throw new Error("Expected project.rollups compute");

    const computedV1 = Promise.withResolvers<void>();
    const releaseV1 = Promise.withResolvers<void>();

    // Commit narrow v1 write (costEstimate = 200).
    await updateProjectCost(item.id, 200);

    const drainV1 = drainDerivedWrites(ctx.db, {
      ...testComputes,
      "project.rollups": async (db, ids) => {
        const result = await baseCompute(db, ids);
        computedV1.resolve();
        await releaseV1.promise;
        return result;
      },
    });

    let outcomeV1: Awaited<ReturnType<typeof drainDerivedWrites>>;
    try {
      await Promise.race([
        computedV1.promise,
        drainV1.then(() => {
          throw new Error("Drain finished before project.rollups paused");
        }),
      ]);

      // Update the project under capture=off and insert ONLY the broad sentinel row
      // so the narrow entity row keeps version = v1 while the broad sentinel advances.
      await unwrapDb(ctx.db).transaction(async (tx) => {
        await withoutDerivedCapture(tx, async () => {
          await tx.execute(
            sql`UPDATE "Project" SET "costEstimate" = 400 WHERE id = ${item.id}::uuid`,
          );
        });
        await tx.execute(sql`
          INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, "dirtyAt")
          VALUES ('table:Project', ${DERIVED_BROAD_ENTITY_ID}::uuid, ${derivedWriteOpSchema.enum.update}, clock_timestamp())
          ON CONFLICT (compute, "entityId") DO UPDATE SET
            op = ${derivedWriteOpSchema.enum.update},
            columns = NULL,
            version = DEFAULT,
            "dirtyAt" = LEAST("DerivedDirtyTarget"."dirtyAt", EXCLUDED."dirtyAt")`);
      });
    } finally {
      releaseV1.resolve();
      outcomeV1 = await drainV1;
    }

    // Broad sentinel must fence obsolete v1 (200) even though (table:Project, item.id) stayed at v1.
    expect(outcomeV1.skipped).toBe(false);
    expect(outcomeV1.fenced).toContain("project.rollups");
    expect(outcomeV1.more).toBe(true);
    expect(await readEstimate(item.id)).toEqual({
      estimate: 100,
      stale: true,
    });

    // Next drain escalates broad Project write to target sweep; sweep publishes 400.
    const outcomeV2 = await drainDerivedWrites(ctx.db, testComputes);
    expect(outcomeV2.broad).toContain("project.rollups");
    await queue.drain(ctx.db, { maxTasks: 1000 });
    expect(await readEstimate(item.id)).toEqual({
      estimate: 400,
      stale: false,
    });
  });

  it("retains DerivedDirtyTarget across failures between meal staleness, coaching dirty mark, and catch-up wake and recovers on restart with queue publication disabled", async () => {
    const db = unwrapDb(ctx.db);
    const product = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic oat milk",
    });
    const recipe = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Synthetic porridge",
    });
    const meal = await insertFieldsFixture(ctx.db, "meal", {
      name: "Synthetic breakfast",
      date: "2026-10-10",
    });
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic member",
      kind: "member",
    });

    const [mr] = await db
      .insert(mealRecipe)
      .values({
        mealId: meal.id,
        recipeId: recipe.id,
        decisions: {
          "0:0": {
            productId: product.shortcode,
          },
        },
        decisionTotalsComputedAt: new Date("2026-10-10T12:00:00.000Z"),
      })
      .returning({ id: mealRecipe.id });

    await db.insert(mealFoodEntry).values({
      mealId: meal.id,
      ledgerPartyId: member.id,
      sourceKind: "product",
      productId: product.id,
      amountValue: 1,
      amountUnit: "each",
    });

    await db.insert(coachingReplayState).values({
      memberId: member.id,
      algorithmVersion: "v1",
      earliestDirtyDate: null,
    });

    await drainAll();

    // Ensure starting state is clean and durable.
    await db.execute(
      sql`UPDATE "MealRecipe" SET "decisionTotalsComputedAt" = '2026-10-10T12:00:00.000Z'::timestamp WHERE id = ${mr!.id}::uuid`,
    );
    await db.execute(
      sql`UPDATE "CoachingReplayState" SET "earliestDirtyDate" = NULL WHERE "memberId" = ${member.id}::uuid`,
    );
    await drainAll();

    const readObligationState = async () => {
      const [mrRes, coachRes, dirtyRows] = await Promise.all([
        db.execute<{ computedAt: Date | null }>(
          sql`SELECT "decisionTotalsComputedAt" AS "computedAt" FROM "MealRecipe" WHERE id = ${mr!.id}::uuid`,
        ),
        db.execute<{ earliestDirtyDate: string | null }>(
          sql`SELECT "earliestDirtyDate" FROM "CoachingReplayState" WHERE "memberId" = ${member.id}::uuid`,
        ),
        readCapturedWrites(ctx.db, 100),
      ]);
      return {
        mealDecisionTotalsComputedAt: mrRes.rows[0]?.computedAt ?? null,
        coachingEarliestDirtyDate: coachRes.rows[0]?.earliestDirtyDate ?? null,
        pendingProductRows: dirtyRows.filter(
          (row) => row.table === "Product" && row.entityId === product.id,
        ).length,
      };
    };

    // Disable queue publication to prove recovery relies strictly on durable PG state.
    queue.restore();

    // Single user write to Product.
    await db.execute(
      sql`UPDATE "Product" SET name = 'Synthetic oat milk v2' WHERE id = ${product.id}::uuid`,
    );
    expect((await readObligationState()).pendingProductRows).toBe(1);

    // Case A: Inject failure AFTER markMealRecipeDecisionTotalsStaleForWrite and BEFORE markCoachingReplayDirtyForTables.
    let mealCalls = 0;
    const failedBetweenMealAndCoaching = await drainDerivedWrites(
      ctx.db,
      testComputes,
      {
        afterRefresh: async (writes, broadTables) => {
          await runDerivedDrainObligations(ctx.db, writes, broadTables, {
            markMealStale: async (database, write, broad) => {
              mealCalls += 1;
              const { markMealRecipeDecisionTotalsStaleForWrite } =
                await import("~/domains/meal/server/repo/decision-totals");
              return markMealRecipeDecisionTotalsStaleForWrite(
                database,
                write,
                broad,
              );
            },
            markCoachingDirty: async () => {
              throw new Error("synthetic crash before coaching dirty mark");
            },
          });
        },
      },
    );

    expect(failedBetweenMealAndCoaching.failure).toBeInstanceOf(Error);
    expect(failedBetweenMealAndCoaching.more).toBe(true);
    expect(mealCalls).toBeGreaterThan(0);
    // Meal staleness committed and was NOT erased, coaching did not commit yet, and DerivedDirtyTarget was NOT deleted!
    expect(await readObligationState()).toEqual({
      mealDecisionTotalsComputedAt: null,
      coachingEarliestDirtyDate: null,
      pendingProductRows: 1,
    });

    // Simulate restart / next drain with ZERO user action and queue publication still disabled.
    let catchUpCallsA = 0;
    const recoveredA = await drainDerivedWrites(ctx.db, testComputes, {
      afterRefresh: async (writes, broadTables) => {
        await runDerivedDrainObligations(ctx.db, writes, broadTables, {
          requestCatchUp: async () => {
            catchUpCallsA += 1;
            return true;
          },
        });
      },
    });

    expect(recoveredA.failure).toBeUndefined();
    expect(recoveredA.more).toBe(false);
    expect(catchUpCallsA).toBe(1);
    expect(await readObligationState()).toEqual({
      mealDecisionTotalsComputedAt: null,
      coachingEarliestDirtyDate: "2026-10-10",
      pendingProductRows: 0,
    });

    // Case B: Reset clean state and inject failure AFTER meal + coaching, BEFORE catch-up wake.
    await db.execute(
      sql`UPDATE "MealRecipe" SET "decisionTotalsComputedAt" = '2026-10-10T12:00:00.000Z'::timestamp WHERE id = ${mr!.id}::uuid`,
    );
    await db.execute(
      sql`UPDATE "CoachingReplayState" SET "earliestDirtyDate" = NULL WHERE "memberId" = ${member.id}::uuid`,
    );
    await db.execute(sql`DELETE FROM "DerivedDirtyTarget"`);

    await db.execute(
      sql`UPDATE "Product" SET name = 'Synthetic oat milk v3' WHERE id = ${product.id}::uuid`,
    );

    const failedBeforeCatchUp = await drainDerivedWrites(ctx.db, testComputes, {
      afterRefresh: async (writes, broadTables) => {
        await runDerivedDrainObligations(ctx.db, writes, broadTables, {
          requestCatchUp: async () => {
            throw new Error("synthetic crash before derived_catch_up wake");
          },
        });
      },
    });

    expect(failedBeforeCatchUp.failure).toBeInstanceOf(Error);
    expect(failedBeforeCatchUp.more).toBe(true);
    // Both meal and coaching committed durably, and DerivedDirtyTarget is retained for catch-up wake recovery!
    expect(await readObligationState()).toEqual({
      mealDecisionTotalsComputedAt: null,
      coachingEarliestDirtyDate: "2026-10-10",
      pendingProductRows: 1,
    });

    // Simulate restart / next drain with ZERO user action.
    let catchUpCallsB = 0;
    const recoveredB = await drainDerivedWrites(ctx.db, testComputes, {
      afterRefresh: async (writes, broadTables) => {
        await runDerivedDrainObligations(ctx.db, writes, broadTables, {
          requestCatchUp: async () => {
            catchUpCallsB += 1;
            return true;
          },
        });
      },
    });

    expect(recoveredB.failure).toBeUndefined();
    expect(recoveredB.more).toBe(false);
    expect(catchUpCallsB).toBe(1);
    expect(await readObligationState()).toEqual({
      mealDecisionTotalsComputedAt: null,
      coachingEarliestDirtyDate: "2026-10-10",
      pendingProductRows: 0,
    });
  });

  it("refuses publication after drain lease expires and lets only the valid lease owner publish", async () => {
    const item = await project("lease race");
    await drainAll();
    expect(await readEstimate(item.id)).toEqual({
      estimate: 100,
      stale: false,
    });

    const baseCompute = derivedComputes["project.rollups"];
    if (typeof baseCompute !== "function")
      throw new Error("Expected project.rollups compute");

    const worker1Prepared = Promise.withResolvers<void>();
    const worker1Resume = Promise.withResolvers<void>();

    await updateProjectCost(item.id, 200);

    const worker1 = drainDerivedWrites(ctx.db, {
      ...testComputes,
      "project.rollups": async (db, ids) => {
        const result = await baseCompute(db, ids);
        worker1Prepared.resolve();
        await worker1Resume.promise;
        return result;
      },
    });

    let worker1Outcome: Awaited<ReturnType<typeof drainDerivedWrites>>;
    let afterWorker2: Awaited<ReturnType<typeof readEstimate>>;
    try {
      await Promise.race([
        worker1Prepared.promise,
        worker1.then(() => {
          throw new Error("Worker 1 finished before pausing");
        }),
      ]);

      // Expire Worker 1's lease so Worker 2 can legitimately claim the lease.
      await unwrapDb(ctx.db).execute(
        sql`UPDATE "DerivedDrain" SET "leasedUntil" = now() - interval '1 second'`,
      );
      await updateProjectCost(item.id, 350);

      const worker2Outcome = await drainDerivedWrites(ctx.db, testComputes);
      expect(worker2Outcome.skipped).toBe(false);
      afterWorker2 = await readEstimate(item.id);
    } finally {
      worker1Resume.resolve();
      worker1Outcome = await worker1;
    }

    expect(worker1Outcome.skipped).toBe(true);
    expect(afterWorker2).toEqual({ estimate: 350, stale: false });
    expect(await readEstimate(item.id)).toEqual({
      estimate: 350,
      stale: false,
    });
  });

  it("preserves oldest unserved dirtyAt on TS upserts and applies 30s search / 5m analytics freshness thresholds", async () => {
    const db = unwrapDb(ctx.db);
    const item = await project("freshness calibration");
    await drainAll();

    // 1. requestDerivedRefresh and requestTargetSweep preserve LEAST(existing.dirtyAt, excluded.dirtyAt).
    await db.execute(sql`
      INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, "dirtyAt")
      VALUES ('table:Project', ${item.id}::uuid, ${derivedWriteOpSchema.enum.update}, now() - interval '45 seconds')`);
    await requestDerivedRefresh(ctx.db, {
      table: "Project",
      ids: [item.id],
    });
    const searchStatus = await readDerivedRecomputeStatus(ctx.db, null);
    // 45s >= 30s search freshness threshold -> warning!
    expect(searchStatus.health).toBe("warning");
    const projectPending = searchStatus.pending.find(
      (entry) => entry.table === "Project",
    );
    expect(projectPending?.oldestAgeMs).toBeGreaterThanOrEqual(40_000);

    await db.execute(sql`DELETE FROM "DerivedDirtyTarget"`);

    // 2. Analytics-only table (ExpenseAttribution) stays ok at 45s and turns warning at 5m+.
    await db.execute(sql`
      INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, "dirtyAt")
      VALUES ('table:ExpenseAttribution', ${item.id}::uuid, ${derivedWriteOpSchema.enum.update}, now() - interval '45 seconds')`);
    const analyticsFresh = await readDerivedRecomputeStatus(ctx.db, null);
    expect(analyticsFresh.health).toBe("ok");

    // Known failure discloses warning immediately even while pending work is under threshold.
    const analyticsWithFailure = await readDerivedRecomputeStatus(ctx.db, {
      batches: 1,
      failures: 1,
      rows: 1,
      lagMsP50: 100,
      lagMsP95: 100,
      lagMsMax: 100,
    });
    expect(analyticsWithFailure.health).toBe("warning");

    await db.execute(sql`
      UPDATE "DerivedDirtyTarget"
      SET "dirtyAt" = now() - interval '6 minutes'
      WHERE compute = 'table:ExpenseAttribution' AND "entityId" = ${item.id}::uuid`);
    const analyticsStale = await readDerivedRecomputeStatus(ctx.db, null);
    expect(analyticsStale.health).toBe("warning");

    // 3. requestTargetSweep preserves oldest dirtyAt across repeated requests.
    await db.execute(sql`DELETE FROM "DerivedDirtyTarget"`);
    await db.execute(sql`
      INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, "dirtyAt")
      VALUES ('sweep:project.searchDocument', ${DERIVED_BROAD_ENTITY_ID}::uuid, ${derivedWriteOpSchema.enum.sweep}, now() - interval '45 seconds')`);
    await requestTargetSweep(ctx.db, "project.searchDocument");
    const sweepStatus = await readDerivedRecomputeStatus(ctx.db, null);
    const searchSweep = sweepStatus.sweeps.find(
      (entry) => entry.target === "project.searchDocument",
    );
    expect(searchSweep?.oldestAgeMs).toBeGreaterThanOrEqual(40_000);
    expect(sweepStatus.health).toBe("warning");
  });
});
