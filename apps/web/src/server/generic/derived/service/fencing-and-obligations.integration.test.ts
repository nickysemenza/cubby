import { entitySchema } from "@cubby/schemas/entity";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import { sql } from "drizzle-orm";
import { createPostgresPool } from "tooling/db/postgres-pool";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { compactOldUnrelatedEmails } from "~/domains/maintenance/server/repo/machinery-retention";
import { commitRecipeTotals } from "~/domains/recipe/server/repo/totals";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import {
  DERIVED_BROAD_ENTITY_ID,
  derivedWriteOpSchema,
} from "~/server/db/derived-write-schema";
import { unwrapDb } from "~/server/db/helpers/core";
import {
  coachingReplayState,
  email as emailTable,
  mealFoodEntry,
  mealRecipe,
} from "~/server/db/schema";
import { insertPayloadWithIdentity } from "~/server/entity-kernel/repo/entity-identity-writer";
import {
  derivedSink,
  isDerivedSink,
  type DerivedComputes,
} from "~/server/generic/derived/repo/compute";
import { loadStoredDerived } from "~/server/generic/derived/repo/read";
import * as rebuildRepo from "~/server/generic/derived/repo/rebuild";
import { rebuildDeclarations } from "~/server/generic/derived/repo/rebuild";
import {
  acquireDrainLease,
  captureSourceRevisionFence,
  deleteCapturedWrites,
  DERIVED_SOURCE_LOCK_PREFIX,
  DrainLeaseLost,
  drainLeaseRemainingMs,
  groupCapturedWrites,
  isSourceRevisionFresh,
  readBroadSentinelVersions,
  readCapturedWrites,
  releaseDrainLease,
  renewDrainLease,
  requestDerivedRefresh,
  requestTargetSweep,
  withoutDerivedCapture,
} from "~/server/generic/derived/repo/write-capture";
import {
  catchUpDerivedPage,
  catchUpQualityPage,
} from "~/server/generic/derived/service/catch-up";
import { drainDerivedWrites } from "~/server/generic/derived/service/drain";
import { rebuildSnapshotPage } from "~/server/generic/derived/service/rebuild";
import { readDerivedRecomputeStatus } from "~/server/generic/derived/service/recompute-status";
import {
  refreshDerivedForWrite,
  sweepDerivedTargetPage,
} from "~/server/generic/derived/service/refresh";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import {
  executeBackgroundJobV4,
  runDerivedDrainObligations,
} from "~/server/workflows/background-tasks/dispatch-v4";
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

  const pausedProjectRollups = (
    paused: PromiseWithResolvers<void>,
    release: PromiseWithResolvers<void>,
  ): DerivedComputes => {
    const baseCompute = derivedComputes["project.rollups"];
    if (typeof baseCompute !== "function")
      throw new Error("Expected project.rollups compute");
    return {
      ...testComputes,
      "project.rollups": async (db, ids) => {
        const result = await baseCompute(db, ids);
        paused.resolve();
        await release.promise;
        return result;
      },
    };
  };

  it("fences obsolete v1 snapshot publication when a newer entity write v2 commits before publish under a valid lease", async () => {
    const item = await project("fence entity");
    await drainAll();
    expect(await readEstimate(item.id)).toEqual({
      estimate: 100,
      stale: false,
    });

    const computedV1 = Promise.withResolvers<void>();
    const releaseV1 = Promise.withResolvers<void>();

    await updateProjectCost(item.id, 200);
    const v1Rows = (await readCapturedWrites(ctx.db, 100)).filter(
      (row) => row.table === "Project" && row.entityId === item.id,
    );
    expect(v1Rows).toHaveLength(1);
    const v1Version = BigInt(v1Rows[0]!.version);

    const drainV1 = drainDerivedWrites(
      ctx.db,
      pausedProjectRollups(computedV1, releaseV1),
    );

    let outcomeV1: Awaited<ReturnType<typeof drainDerivedWrites>>;
    try {
      await Promise.race([
        computedV1.promise,
        drainV1.then(() => {
          throw new Error("Drain finished before project.rollups paused");
        }),
      ]);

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

    expect(outcomeV1.skipped).toBe(false);
    expect(outcomeV1.fenced).toContain("project.rollups");
    expect(outcomeV1.more).toBe(true);
    expect(await readEstimate(item.id)).toEqual({
      estimate: 100,
      stale: true,
    });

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

    expect(outcomeV1.fenced).toContain("project.searchDocument");
    expect(sinkPublishCalls).toBe(0);
    expect(await readSearchTitle(item.id)).toBe("Synthetic Alpha Sink");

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

    const computedV1 = Promise.withResolvers<void>();
    const releaseV1 = Promise.withResolvers<void>();

    await updateProjectCost(item.id, 200);

    const drainV1 = drainDerivedWrites(
      ctx.db,
      pausedProjectRollups(computedV1, releaseV1),
    );

    let outcomeV1: Awaited<ReturnType<typeof drainDerivedWrites>>;
    try {
      await Promise.race([
        computedV1.promise,
        drainV1.then(() => {
          throw new Error("Drain finished before project.rollups paused");
        }),
      ]);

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

    expect(outcomeV1.skipped).toBe(false);
    expect(outcomeV1.fenced).toContain("project.rollups");
    expect(outcomeV1.more).toBe(true);
    expect(await readEstimate(item.id)).toEqual({
      estimate: 100,
      stale: true,
    });

    const outcomeV2 = await drainDerivedWrites(ctx.db, testComputes);
    expect(outcomeV2.broad).toContain("project.rollups");
    await queue.drain(ctx.db, { maxTasks: 1000 });
    expect(await readEstimate(item.id)).toEqual({
      estimate: 400,
      stale: false,
    });
  });

  it.each(["captured row", "broad sentinel"] as const)(
    "refuses a batch whose %s advanced before it started without preparing it, and still proves the lease",
    async (advanced) => {
      const item = await project(`stale before start ${advanced}`);
      await drainAll();
      await updateProjectCost(item.id, 200);
      const capturedRows = await readCapturedWrites(ctx.db, 100);
      const broadBaseline = await readBroadSentinelVersions(ctx.db);

      const fresh = await captureSourceRevisionFence(
        ctx.db,
        ["Project"],
        capturedRows,
        broadBaseline,
      );
      expect(fresh.staleAtCapture).toBe(false);
      await withDatabaseOperationMetrics(async (metrics) => {
        expect(await isSourceRevisionFresh(ctx.db, fresh)).toBe(true);
        expect(metrics.queryCount).toBe(1);
      });

      if (advanced === "captured row") await updateProjectCost(item.id, 300);
      else
        await requestDerivedRefresh(ctx.db, {
          table: "Project",
          ids: [DERIVED_BROAD_ENTITY_ID],
        });
      expect(await isSourceRevisionFresh(ctx.db, fresh)).toBe(false);
      const stale = await captureSourceRevisionFence(
        ctx.db,
        ["Project"],
        capturedRows,
        broadBaseline,
      );
      expect(stale.staleAtCapture).toBe(true);
      expect(await isSourceRevisionFresh(ctx.db, stale)).toBe(false);

      let prepared = 0;
      const computes = {
        ...testComputes,
        "project.rollups": async () => {
          prepared += 1;
          return new Map();
        },
      };
      const refresh = (holder: string) =>
        refreshDerivedForWrite(
          ctx.db,
          computes,
          groupCapturedWrites(capturedRows),
          {
            fence: (tx) => renewDrainLease(tx, holder, 60_000),
            capturedRows,
            broadBaseline,
          },
        );

      const holder = crypto.randomUUID();
      expect(await acquireDrainLease(ctx.db, holder, 10_000)).toBe(true);
      try {
        const outcome = await refresh(holder);
        expect(outcome.fenced).toContain("project.rollups");
        expect(outcome.fencedTables).toContain("Project");
        expect(outcome.refreshed).toBe(0);
        expect(await drainLeaseRemainingMs(ctx.db)).toBeGreaterThan(10_000);
        await expect(refresh(crypto.randomUUID())).rejects.toBeInstanceOf(
          DrainLeaseLost,
        );
        expect(prepared).toBe(0);
      } finally {
        await releaseDrainLease(ctx.db, holder);
      }

      await drainDerivedWrites(ctx.db, testComputes);
      await queue.drain(ctx.db, { maxTasks: 1000 });
      expect(await readEstimate(item.id)).toEqual({
        estimate: advanced === "captured row" ? 300 : 200,
        stale: false,
      });
    },
  );

  it("refuses a fence once its captured row is deleted, and after it is written again", async () => {
    const item = await project("deleted and rewritten");
    await drainAll();
    await updateProjectCost(item.id, 200);
    const capturedRows = await readCapturedWrites(ctx.db, 100);
    const fence = await captureSourceRevisionFence(
      ctx.db,
      ["Project"],
      capturedRows,
      await readBroadSentinelVersions(ctx.db),
    );
    expect(await isSourceRevisionFresh(ctx.db, fence)).toBe(true);
    await deleteCapturedWrites(ctx.db, capturedRows, async () => {});
    expect(await isSourceRevisionFresh(ctx.db, fence)).toBe(false);
    await updateProjectCost(item.id, 300);
    expect(await isSourceRevisionFresh(ctx.db, fence)).toBe(false);
  });

  it("fences out-of-order sequence commits where a lower version commits after a higher version was captured", async () => {
    const p1 = await project("out-of-order low");
    const p2 = await project("out-of-order high");
    await drainAll();
    expect(await readEstimate(p1.id)).toEqual({ estimate: 100, stale: false });
    expect(await readEstimate(p2.id)).toEqual({ estimate: 100, stale: false });

    const pool = createPostgresPool({ connectionString: ctx.databaseUrl });
    const client = await pool.connect();
    try {
      // Allocate a LOWER DerivedDirtyTarget.version on p1 inside an open TX.
      await client.query("BEGIN");
      await client.query(
        `UPDATE "Project" SET "costEstimate" = 999 WHERE id = $1::uuid`,
        [p1.id],
      );

      // Commit a HIGHER DerivedDirtyTarget.version on p2 so the drain captures v_high first.
      await updateProjectCost(p2.id, 200);

      const computedHigh = Promise.withResolvers<void>();
      const releaseHigh = Promise.withResolvers<void>();
      const drainHigh = drainDerivedWrites(
        ctx.db,
        pausedProjectRollups(computedHigh, releaseHigh),
      );

      let outcomeHigh: Awaited<ReturnType<typeof drainDerivedWrites>>;
      try {
        await Promise.race([
          computedHigh.promise,
          drainHigh.then(() => {
            throw new Error("Drain finished before pausing");
          }),
        ]);
        // Commit the LOWER version while compute is in flight!
        await client.query("COMMIT");
      } finally {
        releaseHigh.resolve();
        outcomeHigh = await drainHigh;
      }

      // Per-table digest detects the newly visible lower version and fences publication.
      expect(outcomeHigh.fenced).toContain("project.rollups");
      expect(await readEstimate(p2.id)).toEqual({ estimate: 100, stale: true });

      // Next drain picks up both p1 (999) and p2 (200).
      await drainDerivedWrites(ctx.db, testComputes);
      expect(await readEstimate(p1.id)).toEqual({
        estimate: 999,
        stale: false,
      });
      expect(await readEstimate(p2.id)).toEqual({
        estimate: 200,
        stale: false,
      });
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
      await pool.end();
    }
  });

  it("fences full snapshot rebuild pages (service/rebuild.ts) even after a concurrent drain deletes DerivedDirtyTarget", async () => {
    const item = await project("full rebuild fence");
    await drainAll();
    expect(await readEstimate(item.id)).toEqual({
      estimate: 100,
      stale: false,
    });

    const rebuildComputed = Promise.withResolvers<void>();
    const rebuildResume = Promise.withResolvers<void>();

    const claim = {
      deadline: new Date(Date.now() + 60_000),
      signal: new AbortController().signal,
      renew: async () => true,
      fence: async () => {},
      fenced: async <T>(work: (tx: typeof ctx.db) => Promise<T>) =>
        work(ctx.db),
    };

    const rebuildPromise = rebuildSnapshotPage(
      ctx.db,
      pausedProjectRollups(rebuildComputed, rebuildResume),
      {
        target: "project.rollups",
        afterId: null,
        pages: 4,
        processedRecords: 12,
        cleanAt: "2026-10-01T00:00:00.000Z",
      },
      claim,
    );

    let page: Awaited<ReturnType<typeof rebuildSnapshotPage>>;
    try {
      await Promise.race([
        rebuildComputed.promise,
        rebuildPromise.then(() => {
          throw new Error("rebuildSnapshotPage finished before pausing");
        }),
      ]);

      // Commit a newer write AND drain it completely so DerivedDirtyTarget is empty again!
      await updateProjectCost(item.id, 250);
      await drainDerivedWrites(ctx.db, testComputes);
      expect(await readEstimate(item.id)).toEqual({
        estimate: 250,
        stale: false,
      });
      expect(await readCapturedWrites(ctx.db, 100)).toEqual([]);
    } finally {
      rebuildResume.resolve();
      page = await rebuildPromise;
    }

    // Running page.publish MUST refuse the stale 100 result and restore complete pre-advance cursor state!
    await page.publish?.(ctx.db);
    expect(await readEstimate(item.id)).toEqual({
      estimate: 250,
      stale: false,
    });
    expect(page.done).toBe(false);
    expect(page.availableAt).toBeInstanceOf(Date);
    expect(page.cursor).toEqual(
      expect.objectContaining({
        target: "project.rollups",
        afterId: null,
        pages: 4,
        processedRecords: 12,
        cleanAt: "2026-10-01T00:00:00.000Z",
        finishedAt: null,
      }),
    );
  });

  it("closes the post-read/pre-commit race via non-blocking source advisory locks without deadlocking", async () => {
    const item = await project("advisory commit fence");
    await drainAll();
    expect(await readEstimate(item.id)).toEqual({
      estimate: 100,
      stale: false,
    });

    await updateProjectCost(item.id, 200);

    const pool = createPostgresPool({ connectionString: ctx.databaseUrl });
    const client = await pool.connect();
    try {
      const computedV1 = Promise.withResolvers<void>();
      const releaseV1 = Promise.withResolvers<void>();

      const drainV1 = drainDerivedWrites(
        ctx.db,
        pausedProjectRollups(computedV1, releaseV1),
      );

      let outcomeV1: Awaited<ReturnType<typeof drainDerivedWrites>>;
      try {
        await Promise.race([
          computedV1.promise,
          drainV1.then(() => {
            throw new Error("Drain finished before pausing");
          }),
        ]);

        // Hold the exact shared xact advisory lock that derived_capture triggers take
        // for an uncommitted source write on Project.
        await client.query("BEGIN");
        await client.query(
          `SELECT pg_advisory_xact_lock_shared(hashtext($1))`,
          [`${DERIVED_SOURCE_LOCK_PREFIX}Project`],
        );
      } finally {
        releaseV1.resolve();
        outcomeV1 = await drainV1;
      }

      // Non-blocking pg_try_advisory_xact_lock MUST fail fast with zero deadlock,
      // rolling back obsolete 200 and leaving the dirty row queued.
      expect(outcomeV1.skipped).toBe(false);
      expect(outcomeV1.fenced).toContain("project.rollups");
      expect(outcomeV1.more).toBe(true);
      expect(await readEstimate(item.id)).toEqual({
        estimate: 100,
        stale: true,
      });

      // Concurrent writer commits v2 (350) and releases the shared advisory lock.
      await client.query(
        `UPDATE "Project" SET "costEstimate" = 350 WHERE id = $1::uuid`,
        [item.id],
      );
      await client.query("COMMIT");

      const outcomeV2 = await drainDerivedWrites(ctx.db, testComputes);
      expect(outcomeV2.fenced).toEqual([]);
      expect(await readEstimate(item.id)).toEqual({
        estimate: 350,
        stale: false,
      });
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
      await pool.end();
    }
  });

  it("applies bounded backoff when a target sweep page is fenced by concurrent drain activity", async () => {
    const item = await project("sweep backoff");
    await drainAll();

    const sweepComputed = Promise.withResolvers<void>();
    const sweepResume = Promise.withResolvers<void>();
    const beforeMs = Date.now();

    const sweepPromise = sweepDerivedTargetPage(
      ctx.db,
      pausedProjectRollups(sweepComputed, sweepResume),
      "project.rollups",
      { afterId: null, upTo: 1, processed: 0, fenceRetries: 1 },
    );

    let result: Awaited<ReturnType<typeof sweepDerivedTargetPage>>;
    try {
      await Promise.race([
        sweepComputed.promise,
        sweepPromise.then(() => {
          throw new Error("Sweep finished before pausing");
        }),
      ]);
      // Concurrent drain updates DerivedDrain.xmin while sweep compute is in flight.
      await updateProjectCost(item.id, 450);
      await drainDerivedWrites(ctx.db, testComputes);
    } finally {
      sweepResume.resolve();
      result = await sweepPromise;
    }

    expect(result.done).toBe(false);
    expect(result.cursor).toEqual(
      expect.objectContaining({
        afterId: null,
        processed: 0,
        fenceRetries: 2,
      }),
    );
    expect(result.availableAt).toBeInstanceOf(Date);
    expect(result.availableAt!.getTime()).toBeGreaterThanOrEqual(
      beforeMs + 1_500,
    );
    expect(await readEstimate(item.id)).toEqual({
      estimate: 450,
      stale: false,
    });
  });

  it("does not fence a drain_xmin target sweep on a concurrent source write without a drain, and preserves freshness once drained", async () => {
    const item = await project("sweep drain_xmin write");
    await drainAll();
    expect(await readEstimate(item.id)).toEqual({
      estimate: 100,
      stale: false,
    });

    const sweepComputed = Promise.withResolvers<void>();
    const sweepResume = Promise.withResolvers<void>();

    const sweepPromise = sweepDerivedTargetPage(
      ctx.db,
      pausedProjectRollups(sweepComputed, sweepResume),
      "project.rollups",
      { afterId: null, upTo: 1, processed: 0, fenceRetries: 0 },
    );

    let result: Awaited<ReturnType<typeof sweepDerivedTargetPage>>;
    try {
      await Promise.race([
        sweepComputed.promise,
        sweepPromise.then(() => {
          throw new Error("Sweep finished before pausing");
        }),
      ]);
      // Commit a source write WITHOUT running a drain: DerivedDirtyTarget grows,
      // but DerivedDrain.xmin does not change.
      await updateProjectCost(item.id, 600);
    } finally {
      sweepResume.resolve();
      result = await sweepPromise;
    }

    expect(result.done).toBe(true);
    // The sweep never deletes captured writes, so the newer write remains pending.
    const pendingAfterSweep = (await readCapturedWrites(ctx.db, 100)).filter(
      (row) => row.table === "Project" && row.entityId === item.id,
    );
    expect(pendingAfterSweep).toHaveLength(1);

    const drainOutcome = await drainDerivedWrites(ctx.db, testComputes);
    expect(drainOutcome.fenced).toEqual([]);
    expect(await readEstimate(item.id)).toEqual({
      estimate: 600,
      stale: false,
    });
  });

  it("escalates stuck sweep pages under the drain lease, releases the lease, and wakes derived_drain when writes are pending", async () => {
    const item = await project("sweep lease escalation");
    await drainAll();
    expect(await readEstimate(item.id)).toEqual({
      estimate: 100,
      stale: false,
    });

    const baseCompute = derivedComputes["project.rollups"];
    if (typeof baseCompute !== "function")
      throw new Error("Expected project.rollups compute");

    const sweepComputed = Promise.withResolvers<void>();
    const sweepResume = Promise.withResolvers<void>();
    queue.messages.length = 0;

    const sweepPromise = sweepDerivedTargetPage(
      ctx.db,
      {
        ...testComputes,
        "project.rollups": async (db, ids) => {
          const result = await baseCompute(db, ids);
          sweepComputed.resolve();
          await sweepResume.promise;
          return result;
        },
      },
      "project.rollups",
      { afterId: null, upTo: 1, processed: 0, fenceRetries: 2 },
    );

    let result: Awaited<ReturnType<typeof sweepDerivedTargetPage>>;
    try {
      await Promise.race([
        sweepComputed.promise,
        sweepPromise.then(() => {
          throw new Error("Escalated sweep finished before pausing");
        }),
      ]);

      // Drain lease must be actively held while the escalated sweep computes.
      const during = await unwrapDb(ctx.db).execute<{
        holder: string | null;
        active: boolean;
      }>(
        sql`SELECT holder::text AS holder, (holder IS NOT NULL AND "leasedUntil" > now()) AS active
          FROM "DerivedDrain" WHERE id = 1`,
      );
      expect(during.rows[0]?.active).toBe(true);
      expect(during.rows[0]?.holder).not.toBeNull();

      // A concurrent source write lands during compute; lease_only must not self-fence.
      await updateProjectCost(item.id, 700);

      // A concurrent drain of that write sees the held lease and skips cleanly.
      const skippedDrain = await drainDerivedWrites(ctx.db, testComputes);
      expect(skippedDrain.skipped).toBe(true);
    } finally {
      const drainWakesBeforeResume = queue.messages.filter(
        (m) => m.version === 4 && m.kind === "derived_drain",
      ).length;
      sweepResume.resolve();
      result = await sweepPromise;
      const drainWakesAfterResume = queue.messages.filter(
        (m) => m.version === 4 && m.kind === "derived_drain",
      ).length;
      expect(drainWakesAfterResume).toBeGreaterThan(drainWakesBeforeResume);
    }

    expect(result.done).toBe(true);

    // Drain lease must be released when the escalated sweep page finishes.
    const after = await unwrapDb(ctx.db).execute<{
      holder: string | null;
      leasedUntil: Date | null;
    }>(
      sql`SELECT holder::text AS holder, "leasedUntil" FROM "DerivedDrain" WHERE id = 1`,
    );
    expect(after.rows[0]?.holder).toBeNull();
    expect(after.rows[0]?.leasedUntil).toBeNull();

    // Pending captured writes must wake derived_drain after lease release.
    expect(queue.messages).toContainEqual({
      version: 4,
      kind: "derived_drain",
    });

    await drainDerivedWrites(ctx.db, testComputes);
    expect(await readEstimate(item.id)).toEqual({
      estimate: 700,
      stale: false,
    });
  });

  it("defers escalated sweep pages without incrementing fenceRetries when another holder owns the drain lease", async () => {
    await project("sweep lease busy");
    await drainAll();

    const otherHolder = crypto.randomUUID();
    expect(await acquireDrainLease(ctx.db, otherHolder, 60_000)).toBe(true);
    try {
      const beforeMs = Date.now();
      const result = await sweepDerivedTargetPage(
        ctx.db,
        testComputes,
        "project.rollups",
        { afterId: null, upTo: 3, processed: 5, fenceRetries: 2 },
      );

      expect(result.done).toBe(false);
      expect(result.cursor).toEqual({
        afterId: null,
        upTo: 3,
        processed: 5,
        fenceRetries: 2,
      });
      expect(result.availableAt).toBeInstanceOf(Date);
      expect(result.availableAt!.getTime()).toBeGreaterThanOrEqual(
        beforeMs + 1_500,
      );

      const lease = await unwrapDb(ctx.db).execute<{ holder: string | null }>(
        sql`SELECT holder::text AS holder FROM "DerivedDrain" WHERE id = 1`,
      );
      expect(lease.rows[0]?.holder).toBe(otherHolder);
    } finally {
      await releaseDrainLease(ctx.db, otherHolder);
    }
  });

  it("fences a drain_xmin target sweep when a concurrent drain renews its lease during compute or publish", async () => {
    const item = await project("Alpha Sweep Lease Renew");
    await drainAll();

    const holder = crypto.randomUUID();
    expect(await acquireDrainLease(ctx.db, holder, 60_000)).toBe(true);
    try {
      // 1. Lease renewal during compute fences before publish.
      const baseCompute = derivedComputes["project.rollups"];
      if (typeof baseCompute !== "function")
        throw new Error("Expected project.rollups compute");

      const sweepComputed = Promise.withResolvers<void>();
      const sweepResume = Promise.withResolvers<void>();
      const beforeComputeFenceMs = Date.now();

      const computeFencePromise = sweepDerivedTargetPage(
        ctx.db,
        {
          ...testComputes,
          "project.rollups": async (db, ids) => {
            const result = await baseCompute(db, ids);
            sweepComputed.resolve();
            await sweepResume.promise;
            return result;
          },
        },
        "project.rollups",
        { afterId: null, upTo: 1, processed: 0, fenceRetries: 0 },
      );

      let computeFenceResult: Awaited<
        ReturnType<typeof sweepDerivedTargetPage>
      >;
      try {
        await Promise.race([
          sweepComputed.promise,
          computeFencePromise.then(() => {
            throw new Error("Sweep finished before pausing");
          }),
        ]);
        await renewDrainLease(ctx.db, holder, 60_000);
      } finally {
        sweepResume.resolve();
        computeFenceResult = await computeFencePromise;
      }

      expect(computeFenceResult.done).toBe(false);
      expect(computeFenceResult.cursor).toEqual({
        afterId: null,
        upTo: 1,
        processed: 0,
        fenceRetries: 1,
      });
      expect(computeFenceResult.availableAt).toBeInstanceOf(Date);
      expect(computeFenceResult.availableAt!.getTime()).toBeGreaterThanOrEqual(
        beforeComputeFenceMs + 900,
      );

      // 2. Lease renewal committed right between pre-write check and post-write
      //    assertSourceRevisionCommitFence rolls back the sink write cleanly.
      const baseSearchSink = derivedComputes["search.project"];
      if (!baseSearchSink || !isDerivedSink(baseSearchSink))
        throw new Error("Expected search.project sink");

      await unwrapDb(ctx.db).execute(
        sql`UPDATE "SearchDocument" SET title = 'Synthetic Pre-Sweep Title'
          WHERE "entityKind" = ${entitySchema.enum.project} AND "entityId" = ${item.id}::uuid`,
      );

      const pool = createPostgresPool({ connectionString: ctx.databaseUrl });
      const client = await pool.connect();
      try {
        let publishCalled = false;
        const postWriteResult = await sweepDerivedTargetPage(
          ctx.db,
          {
            ...testComputes,
            "search.project": derivedSink({
              preparationBatchSize: baseSearchSink.preparationBatchSize,
              prepare: (db, ids) => baseSearchSink.prepare(db, ids),
              publish: async (tx, ids, prepared, followUpLimit) => {
                publishCalled = true;
                await baseSearchSink.publish(tx, ids, prepared, followUpLimit);
                await client.query(
                  `UPDATE "DerivedDrain" SET "leasedUntil" = now() + interval '60 seconds'
                   WHERE id = 1 AND holder = $1::uuid`,
                  [holder],
                );
              },
            }),
          },
          "project.searchDocument",
          { afterId: null, upTo: 2, processed: 0, fenceRetries: 0 },
        );

        expect(publishCalled).toBe(true);
        expect(postWriteResult.done).toBe(false);
        expect(postWriteResult.cursor).toEqual({
          afterId: null,
          upTo: 2,
          processed: 0,
          fenceRetries: 1,
        });
      } finally {
        client.release();
        await pool.end();
      }
      expect(await readSearchTitle(item.id)).toBe("Synthetic Pre-Sweep Title");
    } finally {
      await releaseDrainLease(ctx.db, holder);
    }
  });

  it("fences a drain_xmin target sweep immediately via FOR SHARE NOWAIT when an uncommitted drain holds a lock on DerivedDrain", async () => {
    const item = await project("Alpha Sweep Uncommitted Drain");
    await drainAll();

    const holder = crypto.randomUUID();
    expect(await acquireDrainLease(ctx.db, holder, 60_000)).toBe(true);
    const pool = createPostgresPool({ connectionString: ctx.databaseUrl });
    const client = await pool.connect();
    try {
      const baseSearchSink = derivedComputes["search.project"];
      if (!baseSearchSink || !isDerivedSink(baseSearchSink))
        throw new Error("Expected search.project sink");

      await unwrapDb(ctx.db).execute(
        sql`UPDATE "SearchDocument" SET title = 'Synthetic Uncommitted Title'
          WHERE "entityKind" = ${entitySchema.enum.project} AND "entityId" = ${item.id}::uuid`,
      );

      let publishCalled = false;
      const result = await sweepDerivedTargetPage(
        ctx.db,
        {
          ...testComputes,
          "search.project": derivedSink({
            preparationBatchSize: baseSearchSink.preparationBatchSize,
            prepare: (db, ids) => baseSearchSink.prepare(db, ids),
            publish: async (tx, ids, prepared, followUpLimit) => {
              publishCalled = true;
              await baseSearchSink.publish(tx, ids, prepared, followUpLimit);
              // Hold an uncommitted row lock on DerivedDrain (xmin unchanged for other readers).
              await client.query("BEGIN");
              await client.query(
                `UPDATE "DerivedDrain" SET "leasedUntil" = now() + interval '60 seconds'
                 WHERE id = 1 AND holder = $1::uuid`,
                [holder],
              );
            },
          }),
        },
        "project.searchDocument",
        { afterId: null, upTo: 2, processed: 0, fenceRetries: 0 },
      );

      expect(publishCalled).toBe(true);
      expect(result.done).toBe(false);
      expect(result.cursor).toEqual({
        afterId: null,
        upTo: 2,
        processed: 0,
        fenceRetries: 1,
      });
      expect(await readSearchTitle(item.id)).toBe(
        "Synthetic Uncommitted Title",
      );
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
      await pool.end();
      await releaseDrainLease(ctx.db, holder);
    }
  });

  it("rolls back an escalated sweep and preserves the new holder lease when its drain lease is stolen mid-compute", async () => {
    const item = await project("Synthetic Stolen Lease");
    await drainAll();
    expect(await readEstimate(item.id)).toEqual({
      estimate: 100,
      stale: false,
    });

    const baseCompute = derivedComputes["project.rollups"];
    if (typeof baseCompute !== "function")
      throw new Error("Expected project.rollups compute");

    const sweepComputed = Promise.withResolvers<void>();
    const sweepResume = Promise.withResolvers<void>();
    const thiefHolder = crypto.randomUUID();

    await unwrapDb(ctx.db).execute(
      sql`UPDATE "ProjectReadSnapshot"
        SET rollups = jsonb_set(rollups, '{rollup,subtree,costEstimate}', '999'::jsonb)
        WHERE "entityId" = ${item.id}::uuid`,
    );

    const sweepPromise = sweepDerivedTargetPage(
      ctx.db,
      {
        ...testComputes,
        "project.rollups": async (db, ids) => {
          const computed = await baseCompute(db, ids);
          sweepComputed.resolve();
          await sweepResume.promise;
          return computed;
        },
      },
      "project.rollups",
      { afterId: null, upTo: 4, processed: 0, fenceRetries: 2 },
    );

    let result: Awaited<ReturnType<typeof sweepDerivedTargetPage>>;
    try {
      await Promise.race([
        sweepComputed.promise,
        sweepPromise.then(() => {
          throw new Error("Escalated sweep finished before pausing");
        }),
      ]);

      // Simulate lease expiry and theft by another drain holder before publish.
      await unwrapDb(ctx.db).execute(
        sql`UPDATE "DerivedDrain"
          SET holder = ${thiefHolder}::uuid, "leasedUntil" = now() + interval '60 seconds'
          WHERE id = 1`,
      );
    } finally {
      sweepResume.resolve();
      result = await sweepPromise;
    }

    try {
      expect(result.done).toBe(false);
      expect(result.cursor).toEqual({
        afterId: null,
        upTo: 4,
        processed: 0,
        fenceRetries: 3,
      });
      // Stale write was rolled back when renewDrainLease threw DrainLeaseLost.
      expect(await readEstimate(item.id)).toEqual({
        estimate: 999,
        stale: false,
      });
      // Finally block must not clobber the new holder's lease.
      const lease = await unwrapDb(ctx.db).execute<{ holder: string | null }>(
        sql`SELECT holder::text AS holder FROM "DerivedDrain" WHERE id = 1`,
      );
      expect(lease.rows[0]?.holder).toBe(thiefHolder);
    } finally {
      await releaseDrainLease(ctx.db, thiefHolder);
    }
  });

  it("avoids lock inversion and rolls back stale Recipe totals on concurrent Recipe UPDATE vs recipe.totals publish", async () => {
    const recipe = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Synthetic Stew",
    });
    await drainAll();

    const pool = createPostgresPool({ connectionString: ctx.databaseUrl });
    const client = await pool.connect();
    try {
      // Seed an initial dirty row on Recipe so drainDerivedWrites runs recipe.totals.
      await unwrapDb(ctx.db).execute(
        sql`UPDATE "Recipe" SET name = 'Synthetic Stew v1' WHERE id = ${recipe.id}::uuid`,
      );

      const sinkEnteredPublish = Promise.withResolvers<void>();
      let publishSucceeded = false;

      const recipeId = parseEntityId("recipe", recipe.id);
      const staleTotals = {
        calculationVersion: 1,
        ingredients: [],
        cost: {
          amountCents: 111,
          complete: true,
          missingCount: 0,
        },
        nutrition: {
          calories: 111,
          proteinGrams: 1,
          carbsGrams: 1,
          fatGrams: 1,
          fiberGrams: 0,
          sugarGrams: 0,
          sodiumMg: 0,
          complete: true,
          missingCount: 0,
        },
      };

      const recipeTotalsRacingSink = derivedSink({
        prepare: async () => {
          // Hold a concurrent row lock on Recipe + AFTER trigger DerivedDirtyTarget row
          // right before publish enters `FOR NO KEY UPDATE OF "Recipe"` (totals.ts:98).
          await client.query("BEGIN");
          await client.query(
            `UPDATE "Recipe" SET name = 'Synthetic Stew v2' WHERE id = $1::uuid`,
            [recipe.id],
          );
          return staleTotals;
        },
        publish: async (tx, ids, totals) => {
          sinkEnteredPublish.resolve();
          // Trigger real `FOR NO KEY UPDATE OF "Recipe"` while Connection 2 holds Recipe lock!
          await commitRecipeTotals(tx, {
            updates: ids.map((id) => ({
              id: parseEntityId("recipe", id),
              totals: totals as never,
            })),
            freshOnlyIds: [],
          });
          publishSucceeded = true;
        },
      });

      const drainPromise = drainDerivedWrites(ctx.db, {
        ...testComputes,
        "recipe.totals": recipeTotalsRacingSink,
      });

      await Promise.race([
        sinkEnteredPublish.promise,
        drainPromise.then(() => {
          throw new Error("Drain finished before sink entered publish");
        }),
      ]);

      // Give commitRecipeTotals time to block on Recipe's row lock; with no lock
      // on DerivedDirtyTarget before publish, there is ZERO AB-BA deadlock.
      await new Promise((resolve) => setTimeout(resolve, 100));
      await client.query("COMMIT");

      const outcome = await drainPromise;
      expect(outcome.skipped).toBe(false);
      expect(outcome.fenced).toContain("recipe.totals");
      expect(publishSucceeded).toBe(true);

      // Post-write fence MUST have rolled back the stale totals write!
      const { rows } = await unwrapDb(ctx.db).execute<{
        totals: { cost?: { amountCents?: number } } | null;
      }>(sql`SELECT totals FROM "Recipe" WHERE id = ${recipeId}::uuid`);
      expect(rows[0]?.totals?.cost?.amountCents).not.toBe(111);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
      await pool.end();
    }
  });

  it("retains DerivedDirtyTarget across failures between meal staleness, coaching dirty mark, and real queue-disabled catch-up wake and recovers on restart", async () => {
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

    const resetObligationsClean = async () => {
      await db.execute(
        sql`UPDATE "MealRecipe" SET "decisionTotalsComputedAt" = '2026-10-10T12:00:00.000Z'::timestamp WHERE id = ${mr!.id}::uuid`,
      );
      await db.execute(
        sql`UPDATE "CoachingReplayState" SET "earliestDirtyDate" = NULL WHERE "memberId" = ${member.id}::uuid`,
      );
      await db.execute(sql`DELETE FROM "DerivedDirtyTarget"`);
    };
    await resetObligationsClean();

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

    // Disable queue publication completely (BACKGROUND_QUEUE unbound).
    queue.restore();

    await db.execute(
      sql`UPDATE "Product" SET name = 'Synthetic oat milk v2' WHERE id = ${product.id}::uuid`,
    );
    expect((await readObligationState()).pendingProductRows).toBe(1);

    // Case A: Inject failure AFTER markMealRecipeDecisionTotalsStaleForWrite and BEFORE markCoachingReplayDirtyForTables.
    const failedBetweenMealAndCoaching = await drainDerivedWrites(
      ctx.db,
      testComputes,
      {
        afterRefresh: async (writes, broadTables) => {
          await runDerivedDrainObligations(ctx.db, writes, broadTables, {
            markCoachingDirty: async () => {
              throw new Error("synthetic crash before coaching dirty mark");
            },
          });
        },
      },
    );

    expect(failedBetweenMealAndCoaching.failure).toBeDefined();
    expect(failedBetweenMealAndCoaching.more).toBe(true);
    expect(await readObligationState()).toEqual({
      mealDecisionTotalsComputedAt: null,
      coachingEarliestDirtyDate: null,
      pendingProductRows: 1,
    });

    // Case B: Simulate restart while queue publication is STILL disabled (real requestDerivedCatchUp returns false!).
    // Meal & coaching BOTH commit durably, but real catch-up wake returns false -> MUST fail and retain DerivedDirtyTarget!
    const failedQueueDisabledCatchUp = await drainDerivedWrites(
      ctx.db,
      testComputes,
      {
        afterRefresh: async (writes, broadTables) => {
          await runDerivedDrainObligations(ctx.db, writes, broadTables);
        },
      },
    );

    expect(failedQueueDisabledCatchUp.failure).toBeInstanceOf(Error);
    expect(failedQueueDisabledCatchUp.more).toBe(true);
    expect(await readObligationState()).toEqual({
      mealDecisionTotalsComputedAt: null,
      coachingEarliestDirtyDate: "2026-10-10",
      pendingProductRows: 1,
    });

    // Now restore the real background queue (ZERO user action, ZERO stubbing of requestCatchUp!).
    queue = captureBackgroundQueue();
    const recovered = await drainDerivedWrites(ctx.db, testComputes, {
      afterRefresh: async (writes, broadTables) => {
        await runDerivedDrainObligations(ctx.db, writes, broadTables);
      },
    });

    expect(recovered.failure).toBeUndefined();
    expect(recovered.more).toBe(false);
    expect(queue.messages).toContainEqual(
      expect.objectContaining({ kind: "derived_catch_up" }),
    );
    expect(await readObligationState()).toEqual({
      mealDecisionTotalsComputedAt: null,
      coachingEarliestDirtyDate: "2026-10-10",
      pendingProductRows: 0,
    });

    // Case C: Verify executeBackgroundJobV4 does NOT amplify retries by enqueuing a duplicate derived_drain on failure.
    await resetObligationsClean();
    await db.execute(
      sql`UPDATE "Product" SET name = 'Synthetic oat milk v3' WHERE id = ${product.id}::uuid`,
    );
    const sentKinds: string[] = [];
    setCfEnv(
      fromPartial<Env>({
        BACKGROUND_QUEUE: {
          sendBatch: async (batch: Iterable<{ body: { kind?: string } }>) => {
            for (const { body } of batch) {
              if (body.kind) sentKinds.push(body.kind);
              if (body.kind === "derived_catch_up") {
                throw new Error("synthetic catch-up enqueue failure");
              }
            }
          },
        },
      }),
    );
    let caught: unknown;
    try {
      await executeBackgroundJobV4(ctx.db, {
        version: 4,
        kind: "derived_drain",
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const messages =
      caught instanceof AggregateError
        ? [caught.message, ...caught.errors.map(String)]
        : [String(caught)];
    expect(messages.join("\n")).toContain("synthetic catch-up enqueue failure");
    expect(sentKinds).toContain("derived_catch_up");
    expect(sentKinds.filter((kind) => kind === "derived_drain")).toEqual([]);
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

    await db.execute(sql`
      INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, "dirtyAt")
      VALUES ('table:Project', ${item.id}::uuid, ${derivedWriteOpSchema.enum.update}, now() - interval '45 seconds')`);
    await requestDerivedRefresh(ctx.db, {
      table: "Project",
      ids: [item.id],
    });
    const searchStatus = await readDerivedRecomputeStatus(ctx.db, null);
    expect(searchStatus.health).toBe("warning");
    const projectPending = searchStatus.pending.find(
      (entry) => entry.table === "Project",
    );
    expect(projectPending?.oldestAgeMs).toBeGreaterThanOrEqual(40_000);

    await db.execute(sql`DELETE FROM "DerivedDirtyTarget"`);

    await db.execute(sql`
      INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, "dirtyAt")
      VALUES ('table:ExpenseAttribution', ${item.id}::uuid, ${derivedWriteOpSchema.enum.update}, now() - interval '45 seconds')`);
    const analyticsFresh = await readDerivedRecomputeStatus(ctx.db, null);
    expect(analyticsFresh.health).toBe("ok");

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
    // Verify real derived_capture() trigger preserves oldest unserved dirtyAt across repeated writes while advancing version.
    await db.execute(sql`DELETE FROM "DerivedDirtyTarget"`);
    await updateProjectCost(item.id, 150);
    await db.execute(sql`
      UPDATE "DerivedDirtyTarget"
      SET "dirtyAt" = now() - interval '45 seconds'
      WHERE compute = 'table:Project' AND "entityId" = ${item.id}::uuid`);
    const beforeTrigger = await db.execute<{
      version: string;
      dirtyAt: string;
    }>(
      sql`SELECT version::text AS version, "dirtyAt"::text AS "dirtyAt" FROM "DerivedDirtyTarget"
          WHERE compute = 'table:Project' AND "entityId" = ${item.id}::uuid`,
    );
    await updateProjectCost(item.id, 225);
    const afterTrigger = await db.execute<{ version: string; dirtyAt: string }>(
      sql`SELECT version::text AS version, "dirtyAt"::text AS "dirtyAt" FROM "DerivedDirtyTarget"
          WHERE compute = 'table:Project' AND "entityId" = ${item.id}::uuid`,
    );
    expect(BigInt(afterTrigger.rows[0]!.version)).toBeGreaterThan(
      BigInt(beforeTrigger.rows[0]!.version),
    );
    expect(afterTrigger.rows[0]!.dirtyAt).toBe(beforeTrigger.rows[0]!.dirtyAt);
    const triggerFreshness = await readDerivedRecomputeStatus(ctx.db, null);
    expect(triggerFreshness.health).toBe("warning");
    expect(
      triggerFreshness.pending.find((entry) => entry.table === "Project")
        ?.oldestAgeMs,
    ).toBeGreaterThanOrEqual(40_000);
  });

  it("interlocks real derived_capture() trigger shared xact advisory lock with non-blocking publisher commit fence", async () => {
    const item = await project("real trigger commit fence");
    await drainAll();
    expect(await readEstimate(item.id)).toEqual({
      estimate: 100,
      stale: false,
    });

    await updateProjectCost(item.id, 200);

    const pool = createPostgresPool({ connectionString: ctx.databaseUrl });
    const client = await pool.connect();
    try {
      const computedV1 = Promise.withResolvers<void>();
      const releaseV1 = Promise.withResolvers<void>();

      const drainV1 = drainDerivedWrites(
        ctx.db,
        pausedProjectRollups(computedV1, releaseV1),
      );

      let outcomeV1: Awaited<ReturnType<typeof drainDerivedWrites>>;
      try {
        await Promise.race([
          computedV1.promise,
          drainV1.then(() => {
            throw new Error("Drain finished before pausing");
          }),
        ]);

        // Uncommitted real UPDATE triggers derived_capture(), which acquires
        // pg_advisory_xact_lock_shared(hashtext('cubby:derived-src:Project'))
        // without any manual advisory lock call.
        await client.query("BEGIN");
        await client.query(
          `UPDATE "Project" SET "costEstimate" = 425 WHERE id = $1::uuid`,
          [item.id],
        );
      } finally {
        releaseV1.resolve();
        outcomeV1 = await drainV1;
      }

      // Publisher fails fast on pg_try_advisory_xact_lock with zero deadlock,
      // rolling back stale 200 while the newer uncommitted write stays live.
      expect(outcomeV1.skipped).toBe(false);
      expect(outcomeV1.fenced).toContain("project.rollups");
      expect(outcomeV1.more).toBe(true);
      expect(await readEstimate(item.id)).toEqual({
        estimate: 100,
        stale: true,
      });

      await client.query("COMMIT");

      const outcomeV2 = await drainDerivedWrites(ctx.db, testComputes);
      expect(outcomeV2.fenced).toEqual([]);
      expect(await readEstimate(item.id)).toEqual({
        estimate: 425,
        stale: false,
      });
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
      await pool.end();
    }
  });

  it("fences stale catchUpDerivedPage search and recipe.totals publishes after a newer drain commits", async () => {
    const claim = {
      deadline: new Date(Date.now() + 60_000),
      signal: new AbortController().signal,
      renew: async () => true,
      fence: async () => {},
      fenced: async <T>(work: (tx: typeof ctx.db) => Promise<T>) =>
        work(ctx.db),
    };

    // 1. Search catch-up (dirtySearchRefs): prepare V1, drain V2 before publish -> V1 must NOT overwrite V2.
    const item = await project("CatchUp V1");
    await drainAll();
    expect(await readSearchTitle(item.id)).toBe("Synthetic CatchUp V1");

    const searchPage = await catchUpDerivedPage(
      ctx.db,
      testComputes,
      {
        phase: "recipe_totals",
        afterRecipeId: null,
        afterMealRecipeId: null,
        kindIndex: 0,
        skippedIds: [],
        dirtySearchRefs: [{ entityKind: "project", entityId: item.id }],
        processed: 0,
      },
      claim,
    );

    // Commit V2 and drain it completely before catch-up publishes V1.
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "Project" SET name = 'Synthetic CatchUp V2' WHERE id = ${item.id}::uuid`,
    );
    await drainDerivedWrites(ctx.db, testComputes);
    expect(await readSearchTitle(item.id)).toBe("Synthetic CatchUp V2");

    await searchPage.publish?.(ctx.db);
    expect(await readSearchTitle(item.id)).toBe("Synthetic CatchUp V2");
    expect(searchPage.done).toBe(false);
    expect(searchPage.availableAt).toBeInstanceOf(Date);
    expect(searchPage.cursor).toEqual(
      expect.objectContaining({
        dirtySearchRefs: [{ entityKind: "project", entityId: item.id }],
      }),
    );

    // 2. Recipe totals catch-up: prepare stale totals (111), drain newer totals (555) before publish -> 111 fenced.
    const recipe = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Synthetic CatchUp Soup",
    });
    await drainAll();
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "Recipe" SET "totalsComputedAt" = NULL, totals = NULL WHERE id = ${recipe.id}::uuid`,
    );
    await drainAll();

    const makeTotals = (amountCents: number) => ({
      calculationVersion: 1,
      ingredients: [],
      cost: { amountCents, complete: true, missingCount: 0 },
      nutrition: {
        calories: amountCents,
        proteinGrams: 1,
        carbsGrams: 1,
        fatGrams: 1,
        fiberGrams: 0,
        sugarGrams: 0,
        sodiumMg: 0,
        complete: true,
        missingCount: 0,
      },
    });

    const totalsSinkFor = (amount: number) =>
      derivedSink({
        prepare: async () => makeTotals(amount),
        publish: async (tx, ids, totals) => {
          await commitRecipeTotals(tx, {
            updates: ids.map((id) => ({
              id: parseEntityId("recipe", id),
              totals: totals as never,
            })),
            freshOnlyIds: [],
          });
        },
      });

    const recipePage = await catchUpDerivedPage(
      ctx.db,
      { ...testComputes, "recipe.totals": totalsSinkFor(111) },
      { phase: "recipe_totals", afterRecipeId: null },
      claim,
    );

    // Newer write + drain publishes 555 before catch-up publishes 111.
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "Recipe" SET name = 'Synthetic CatchUp Soup V2' WHERE id = ${recipe.id}::uuid`,
    );
    await drainDerivedWrites(ctx.db, {
      ...testComputes,
      "recipe.totals": totalsSinkFor(555),
    });

    await recipePage.publish?.(ctx.db);
    const { rows } = await unwrapDb(ctx.db).execute<{
      totals: { cost?: { amountCents?: number } } | null;
    }>(sql`SELECT totals FROM "Recipe" WHERE id = ${recipe.id}::uuid`);
    expect(rows[0]?.totals?.cost?.amountCents).toBe(555);
    expect(recipePage.done).toBe(false);
    expect(recipePage.availableAt).toBeInstanceOf(Date);
    expect(recipePage.cursor).toEqual(
      expect.objectContaining({ phase: "recipe_totals", afterRecipeId: null }),
    );
  });

  it("retains DerivedDirtyTarget on an ingredient-only write when queue is disabled until catch-up wake succeeds", async () => {
    const db = unwrapDb(ctx.db);
    const ingredient = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Synthetic Flour",
    });
    await drainAll();

    // Disable queue publication completely.
    queue.restore();

    await db.execute(
      sql`UPDATE "Ingredient" SET name = 'Synthetic Whole Wheat Flour' WHERE id = ${ingredient.id}::uuid`,
    );

    const failed = await drainDerivedWrites(ctx.db, testComputes, {
      afterRefresh: async (writes, broadTables) => {
        await runDerivedDrainObligations(ctx.db, writes, broadTables);
      },
    });
    expect(failed.failure).toBeInstanceOf(Error);
    expect(failed.more).toBe(true);
    const retained = (await readCapturedWrites(ctx.db, 100)).filter(
      (row) => row.table === "Ingredient" && row.entityId === ingredient.id,
    );
    expect(retained).toHaveLength(1);

    // Restore queue and re-drain with zero user action: catch-up wake succeeds and clears DerivedDirtyTarget.
    queue = captureBackgroundQueue();
    const recovered = await drainDerivedWrites(ctx.db, testComputes, {
      afterRefresh: async (writes, broadTables) => {
        await runDerivedDrainObligations(ctx.db, writes, broadTables);
      },
    });
    expect(recovered.failure).toBeUndefined();
    expect(recovered.more).toBe(false);
    expect(queue.messages).toContainEqual(
      expect.objectContaining({ kind: "derived_catch_up" }),
    );
    expect(await readCapturedWrites(ctx.db, 100)).toEqual([]);
  });

  it("preserves the original captured row's older dirtyAt when handing off to a target sweep", async () => {
    const db = unwrapDb(ctx.db);
    const item = await project("sweep handoff dirtyAt");
    await drainAll();

    await updateProjectCost(item.id, 222);
    await db.execute(sql`
      UPDATE "DerivedDirtyTarget"
      SET "dirtyAt" = now() - interval '12 minutes'
      WHERE compute = 'table:Project' AND "entityId" = ${item.id}::uuid`);

    const outcome = await drainDerivedWrites(ctx.db, {
      ...testComputes,
      "project.rollups": async () => {
        throw new Error("synthetic compute failure forcing sweep handoff");
      },
    });
    expect(outcome.broad).toContain("project.rollups");

    const status = await readDerivedRecomputeStatus(ctx.db, null);
    const sweep = status.sweeps.find(
      (entry) => entry.target === "project.rollups",
    );
    expect(sweep).toBeDefined();
    expect(sweep!.oldestAgeMs).toBeGreaterThanOrEqual(10 * 60_000);
    expect(status.health).toBe("warning");
  });

  it("skips afterRefresh obligations for retained fenced writes until they actually complete", async () => {
    const item = await project("fenced skip obligations");
    await drainAll();

    const baseCompute = derivedComputes["project.rollups"];
    if (typeof baseCompute !== "function")
      throw new Error("Expected project.rollups compute");

    const computedV1 = Promise.withResolvers<void>();
    const releaseV1 = Promise.withResolvers<void>();
    const afterRefreshBatches: string[][] = [];

    await updateProjectCost(item.id, 200);
    const drainV1 = drainDerivedWrites(
      ctx.db,
      {
        ...testComputes,
        "project.rollups": async (db, ids) => {
          const result = await baseCompute(db, ids);
          computedV1.resolve();
          await releaseV1.promise;
          return result;
        },
      },
      {
        afterRefresh: async (writes) => {
          afterRefreshBatches.push(writes.map((write) => write.table));
        },
      },
    );

    let outcomeV1: Awaited<ReturnType<typeof drainDerivedWrites>>;
    try {
      await Promise.race([
        computedV1.promise,
        drainV1.then(() => {
          throw new Error("Drain finished before pausing");
        }),
      ]);
      await updateProjectCost(item.id, 300);
    } finally {
      releaseV1.resolve();
      outcomeV1 = await drainV1;
    }

    // Project was fenced and retained -> afterRefresh MUST NOT run for retained fenced rows.
    expect(outcomeV1.fenced).toContain("project.rollups");
    expect(outcomeV1.drained).toBe(0);
    expect(afterRefreshBatches).toEqual([]);

    // Next drain completes cleanly and runs afterRefresh once for Project.
    const outcomeV2 = await drainDerivedWrites(ctx.db, testComputes, {
      afterRefresh: async (writes) => {
        afterRefreshBatches.push(writes.map((write) => write.table));
      },
    });
    expect(outcomeV2.fenced).toEqual([]);
    expect(outcomeV2.more).toBe(false);
    expect(afterRefreshBatches).toEqual([["Project"]]);
  });

  it.each(["declaration", "handoff"] as const)(
    "retains fenced rows and completes unrelated obligations after a later %s fails",
    async (failurePoint) => {
      const item = await project("mixed fence and failure");
      const ingredient = await insertFieldsFixture(ctx.db, "ingredient", {
        name: "Synthetic Mixed Failure Ingredient",
      });
      await drainAll();
      await unwrapDb(ctx.db).execute(sql`
        UPDATE "Project" SET "costEstimate" = 200, name = 'Synthetic Changed Project'
        WHERE id = ${item.id}::uuid`);
      await requestDerivedRefresh(ctx.db, {
        table: "Ingredient",
        ids: [
          failurePoint === "handoff" ? DERIVED_BROAD_ENTITY_ID : ingredient.id,
        ],
      });

      const failure = new Error(`Synthetic ${failurePoint} failure`);
      const computes =
        failurePoint === "declaration"
          ? {
              ...testComputes,
              "search.project": derivedSink({
                prepare: async () => {
                  throw failure;
                },
                publish: async () => {},
              }),
            }
          : testComputes;
      let failedHandoff: string | undefined;
      if (failurePoint === "handoff") {
        setCfEnv(
          fromPartial<Env>({
            BACKGROUND_QUEUE: {
              send: async (body: (typeof queue.messages)[number]) => {
                if (
                  body.version === 4 &&
                  body.kind === "derived_target_sweep" &&
                  !failedHandoff
                ) {
                  failedHandoff = body.target;
                  throw failure;
                }
                queue.messages.push(body);
              },
            },
          }),
        );
      }

      const batches: { tables: string[]; broadTables: readonly string[] }[] =
        [];
      const options = {
        afterRefresh: async (writes, broadTables) => {
          batches.push({
            tables: writes.map((write) => write.table),
            broadTables,
          });
        },
      } satisfies NonNullable<Parameters<typeof drainDerivedWrites>[2]>;
      const ingredientBatch = {
        tables: ["Ingredient"],
        broadTables: failurePoint === "handoff" ? ["Ingredient"] : [],
      };
      const projectRow = (await readCapturedWrites(ctx.db, 100)).find(
        (row) => row.table === "Project" && row.entityId === item.id,
      );
      expect(projectRow).toBeDefined();

      const pool = createPostgresPool({ connectionString: ctx.databaseUrl });
      const client = await pool.connect();
      let outcome: Awaited<ReturnType<typeof drainDerivedWrites>>;
      try {
        // Fence at commit without advancing the version. An erroneous final
        // delete can remove this exact captured row.
        await client.query("BEGIN");
        await client.query(
          "SELECT pg_advisory_xact_lock_shared(hashtext($1))",
          [`${DERIVED_SOURCE_LOCK_PREFIX}Project`],
        );
        outcome = await drainDerivedWrites(ctx.db, computes, options);
      } finally {
        await client.query("ROLLBACK");
        client.release();
        await pool.end();
      }

      expect(outcome.failure).toBe(failure);
      expect(batches).toEqual([ingredientBatch]);
      expect(outcome.fenced).toContain("project.rollups");
      expect(outcome.drained).toBe(1);
      expect(outcome.more).toBe(true);
      expect(await readCapturedWrites(ctx.db, 100)).toEqual([projectRow]);
      const sweepTargets = [
        "project.rollups",
        ...(failedHandoff ? [failedHandoff] : []),
      ];
      expect(outcome.broad).toEqual(expect.arrayContaining(sweepTargets));
      expect(queue.messages).toEqual(
        expect.arrayContaining(
          sweepTargets.map((target) =>
            expect.objectContaining({ kind: "derived_target_sweep", target }),
          ),
        ),
      );

      const recovered = await drainDerivedWrites(ctx.db, testComputes, options);
      expect(recovered.failure).toBeUndefined();
      expect(recovered.more).toBe(false);
      expect(batches).toEqual([
        ingredientBatch,
        { tables: ["Project"], broadTables: [] },
      ]);
    },
  );

  it("defers overlapping derived_catch_up wakes when active and restarts catch-up when earlier phases turn stale", async () => {
    // 1. Overlapping fresh derived_catch_up while CronGate slot is active MUST defer (not drop).
    const deferred: { kind?: string; delaySeconds?: number }[] = [];
    setCfEnv(
      fromPartial<Env>({
        BACKGROUND_QUEUE: {
          sendBatch: async (
            batch: Iterable<{
              body: { kind?: string };
              delaySeconds?: number;
            }>,
          ) => {
            for (const entry of batch) {
              deferred.push({
                kind: entry.body.kind,
                delaySeconds: entry.delaySeconds,
              });
            }
          },
        },
        CRON_GATE: {
          idFromName: (name: string) => name as never,
          get: () => ({
            activeSlotCount: async () => 1,
          }),
        },
      }),
    );

    await executeBackgroundJobV4(ctx.db, {
      version: 4,
      kind: "derived_catch_up",
    });
    expect(deferred).toContainEqual({
      kind: "derived_catch_up",
      delaySeconds: 15,
    });

    // 2. Finishing search phase re-checks earlier phases and restarts if new stale recipe totals appeared.
    queue = captureBackgroundQueue();
    const recipe = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Synthetic Late Stale Recipe",
    });
    await drainAll();
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "Recipe" SET "totalsComputedAt" = NULL, totals = NULL WHERE id = ${recipe.id}::uuid`,
    );
    const claim = {
      deadline: new Date(Date.now() + 60_000),
      signal: new AbortController().signal,
      renew: async () => true,
      fence: async () => {},
      fenced: async <T>(work: (tx: typeof ctx.db) => Promise<T>) =>
        work(ctx.db),
    };
    const endOfSearch = await catchUpDerivedPage(
      ctx.db,
      testComputes,
      {
        phase: "search",
        afterRecipeId: null,
        afterMealRecipeId: null,
        kindIndex: 999,
        skippedIds: [],
        dirtySearchRefs: [],
        processed: 5,
      },
      claim,
    );
    expect(endOfSearch.done).toBe(false);
    expect(endOfSearch.cursor).toEqual(
      expect.objectContaining({
        phase: "recipe_totals",
        afterRecipeId: null,
        processed: 5,
        restarts: 1,
      }),
    );

    // 3. Nonempty final search page routes through the same terminal check (restarts once),
    //    while persistently stale rows terminate cleanly once restarts reaches MAX_CATCH_UP_RESTARTS.
    const searchDecls = rebuildDeclarations().filter(
      (entry) => entry.rebuildPhase === "search",
    );
    const lastSearchIndex = searchDecls.length - 1;
    const lastSearchKind = searchDecls[lastSearchIndex]!.entity;
    const finalEntity = await insertFieldsFixture(
      ctx.db,
      lastSearchKind as "shipment",
      {
        name: "Synthetic Final Search Page",
        purpose: "incoming",
      },
    );
    await drainAll();
    await unwrapDb(ctx.db).execute(
      sql`DELETE FROM "SearchDocument" WHERE "entityId" = ${finalEntity.id}::uuid`,
    );
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "Recipe" SET "totalsComputedAt" = NULL, totals = NULL WHERE id = ${recipe.id}::uuid`,
    );

    const nonemptyFinal = await catchUpDerivedPage(
      ctx.db,
      testComputes,
      {
        phase: "search",
        afterRecipeId: null,
        afterMealRecipeId: null,
        kindIndex: lastSearchIndex,
        skippedIds: [],
        dirtySearchRefs: [],
        processed: 5,
        restarts: 0,
      },
      claim,
    );
    expect(nonemptyFinal.done).toBe(false);
    expect(nonemptyFinal.cursor).toEqual(
      expect.objectContaining({
        phase: "recipe_totals",
        afterRecipeId: null,
        processed: 6,
        restarts: 1,
      }),
    );
    expect(nonemptyFinal.publish).toBeDefined();
    await nonemptyFinal.publish!(ctx.db);
    const { rows: recreatedSearch } = await unwrapDb(ctx.db).execute<{
      entityId: string;
    }>(
      sql`SELECT "entityId"::text AS "entityId" FROM "SearchDocument" WHERE "entityId" = ${finalEntity.id}::uuid`,
    );
    expect(recreatedSearch).toHaveLength(1);

    // With restarts already at 1, persistently stale recipe totals MUST terminate (done: true).
    const terminated = await catchUpDerivedPage(
      ctx.db,
      testComputes,
      {
        phase: "search",
        afterRecipeId: null,
        afterMealRecipeId: null,
        kindIndex: lastSearchIndex,
        skippedIds: [],
        dirtySearchRefs: [],
        processed: 6,
        restarts: 1,
      },
      claim,
    );
    expect(terminated.done).toBe(true);
    expect(terminated.cursor).toEqual(
      expect.objectContaining({
        phase: "search",
        restarts: 1,
      }),
    );
  });

  it("propagates parent sweep dirtyAt to dependent sweeps when a target sweep finishes", async () => {
    const db = unwrapDb(ctx.db);
    await drainAll();
    await db.execute(sql`DELETE FROM "DerivedDirtyTarget"`);

    // inventory.valuation has dependent location.valuationRollup.
    await db.execute(sql`
      INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, "dirtyAt")
      VALUES ('sweep:inventory.valuation', ${DERIVED_BROAD_ENTITY_ID}::uuid, ${derivedWriteOpSchema.enum.sweep}, now() - interval '15 minutes')`);

    const page = await sweepDerivedTargetPage(
      ctx.db,
      testComputes,
      "inventory.valuation",
      null,
    );
    expect(page.done).toBe(true);

    const status = await readDerivedRecomputeStatus(ctx.db, null);
    const dependentSweep = status.sweeps.find(
      (entry) => entry.target === "location.valuationRollup",
    );
    expect(dependentSweep).toBeDefined();
    expect(dependentSweep!.oldestAgeMs).toBeGreaterThanOrEqual(13 * 60_000);
    expect(status.health).toBe("warning");
  });

  it("carries explicit sourceVersion/capturedVersion on fences and fences catchUpQualityPage against concurrent source writes", async () => {
    const db = unwrapDb(ctx.db);
    const item = await project("quality catchup fence");
    await drainAll();

    // 1. Verify explicit sourceVersion / capturedVersion generation metadata.
    await updateProjectCost(item.id, 250);
    const capturedRows = await readCapturedWrites(ctx.db, 100);
    const projectRow = capturedRows.find(
      (row) => row.table === "Project" && row.entityId === item.id,
    );
    expect(projectRow).toBeDefined();
    const fence = await captureSourceRevisionFence(
      ctx.db,
      ["Project"],
      capturedRows,
    );
    expect(fence.sourceVersion).toBe(projectRow!.version);
    expect(fence.capturedVersion).toBe(projectRow!.version);
    expect(fence.tableSourceVersions["table:Project"]).toBe(
      projectRow!.version,
    );
    expect(await isSourceRevisionFresh(ctx.db, fence)).toBe(true);

    // Advancing source generation immediately invalidates the fence.
    await updateProjectCost(item.id, 300);
    expect(await isSourceRevisionFresh(ctx.db, fence)).toBe(false);
    await drainAll();

    // 2. Remove the project's QualitySnapshot so catchUpQualityPage picks it up,
    //    then mutate Project after prepare() and before publish() so the fence
    //    refuses the stale quality snapshot and rewinds the cursor.
    await db.execute(sql`
      DELETE FROM "QualitySnapshot"
      WHERE kind = ${entitySchema.enum.project} AND "entityId" = ${item.id}::uuid
    `);
    const page = await catchUpQualityPage(ctx.db, {
      phase: "quality",
      qualityKind: "project",
      processed: 0,
    });
    expect(page.publish).toBeDefined();

    // Concurrent source write lands between prepare() and publish().
    await updateProjectCost(item.id, 500);
    await page.publish!(ctx.db);

    // Stale publication was refused: snapshot was NOT written and cursor rewound cleanly.
    const { rows: snapAfterFenced } = await db.execute<{ entityId: string }>(
      sql`SELECT "entityId"::text AS "entityId" FROM "QualitySnapshot"
          WHERE kind = ${entitySchema.enum.project} AND "entityId" = ${item.id}::uuid`,
    );
    expect(snapAfterFenced).toEqual([]);
    expect(page.done).toBe(false);
    expect(page.availableAt).toBeInstanceOf(Date);
    expect(page.cursor).toEqual(
      expect.objectContaining({
        phase: "quality",
        qualityKind: "project",
        processed: 0,
      }),
    );

    // Next drain + catch-up converges cleanly.
    await drainAll();
    const { rows: snapAfterDrain } = await db.execute<{ entityId: string }>(
      sql`SELECT "entityId"::text AS "entityId" FROM "QualitySnapshot"
          WHERE kind = ${entitySchema.enum.project} AND "entityId" = ${item.id}::uuid`,
    );
    expect(snapAfterDrain).toHaveLength(1);
  });

  it("does not livelock catchUpQualityPage on unrelated writes or drain ticks, bounds hot-target retries, and refuses republishing compacted Emails", async () => {
    const db = unwrapDb(ctx.db);
    const targetProject = await project("quality target no livelock");
    const unrelatedProject = await project("quality unrelated writer");
    await drainAll();

    // 1. Delete only targetProject's QualitySnapshot so catchUpQualityPage picks it up.
    await db.execute(sql`
      DELETE FROM "QualitySnapshot"
      WHERE kind = ${entitySchema.enum.project} AND "entityId" = ${targetProject.id}::uuid
    `);
    const page1 = await catchUpQualityPage(ctx.db, {
      phase: "quality",
      qualityKind: "project",
      processed: 0,
    });
    expect(page1.publish).toBeDefined();

    // Concurrent unrelated write + full drain (advancing DerivedDrain.xmin and Project dirty state)
    // MUST NOT fence targetProject's quality catch-up publication.
    await updateProjectCost(unrelatedProject.id, 999);
    await drainAll();
    await page1.publish!(ctx.db);

    const { rows: targetSnap } = await db.execute<{ entityId: string }>(
      sql`SELECT "entityId"::text AS "entityId" FROM "QualitySnapshot"
          WHERE kind = ${entitySchema.enum.project} AND "entityId" = ${targetProject.id}::uuid`,
    );
    expect(targetSnap).toHaveLength(1);
    expect(page1.availableAt).toBeUndefined();

    // 2. Bounded retry fallback: when cursor.fenceRetries reaches the retry limit,
    //    mutating the same target still refuses stale publication AND advances cursor
    //    instead of livelocking forever.
    await db.execute(sql`
      DELETE FROM "QualitySnapshot"
      WHERE kind = ${entitySchema.enum.project} AND "entityId" = ${targetProject.id}::uuid
    `);
    const pageBounded = await catchUpQualityPage(ctx.db, {
      phase: "quality",
      qualityKind: "project",
      processed: 0,
      fenceRetries: 2,
    });
    await updateProjectCost(targetProject.id, 777);
    await pageBounded.publish!(ctx.db);

    const { rows: skippedSnap } = await db.execute<{ entityId: string }>(
      sql`SELECT "entityId"::text AS "entityId" FROM "QualitySnapshot"
          WHERE kind = ${entitySchema.enum.project} AND "entityId" = ${targetProject.id}::uuid`,
    );
    expect(skippedSnap).toEqual([]);
    expect(pageBounded.availableAt).toBeUndefined();
    expect(pageBounded.cursor).not.toEqual(
      expect.objectContaining({ qualityKind: "project", processed: 0 }),
    );
    await drainAll();

    // 3. Compaction deletion fence: if an old unrelated Email is compacted between
    //    catchUpQualityPage prepare() and publish(), NO QualitySnapshot is republished.
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic quality compaction member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const oldAt = new Date("2026-10-01T00:00:00Z");
    const mailRow = await db.transaction((tx) =>
      insertPayloadWithIdentity(tx, emailTable, "email", {
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-quality-fence-mailbox",
        messageId: "syn-quality-fence-msg",
        checksum: "e".repeat(64),
        classification: "unrelated",
        classificationStage: "rule",
        classificationVersion: "v1",
        status: "completed",
        receivedAt: oldAt,
        createdAt: oldAt,
        updatedAt: oldAt,
      }),
    );

    const emailPage = await catchUpQualityPage(ctx.db, {
      phase: "quality",
      qualityKind: "email",
      processed: 0,
    });
    expect(emailPage.publish).toBeDefined();

    const compacted = await compactOldUnrelatedEmails(ctx.db, {
      now: new Date("2026-12-30T00:00:00Z"),
    });
    expect(compacted.affected).toBe(1);

    await emailPage.publish!(ctx.db);

    const { rows: compactedEmailSnap } = await db.execute<{
      entityId: string;
    }>(
      sql`SELECT "entityId"::text AS "entityId" FROM "QualitySnapshot"
          WHERE kind = ${entitySchema.enum.email} AND "entityId" = ${mailRow.id}::uuid`,
    );
    expect(compactedEmailSnap).toEqual([]);
  });

  it("skips empty publishSnapshotPage transactions in runDerivedDrainObligations for non-meal writes", async ({
    onTestFinished,
  }) => {
    const publishSpy = vi.spyOn(rebuildRepo, "publishSnapshotPage");
    onTestFinished(() => publishSpy.mockRestore());

    const nonMealTables = [
      "Email",
      "Decision",
      "Purchase",
      "Expense",
      "Shipment",
      "Vendor",
      "OrderMail",
      "OrderMailEvent",
      "Run",
      "ShopOrder",
    ];
    const nonMealWrites = nonMealTables.map((table) => ({
      table,
      ids: [crypto.randomUUID()],
      columns: [],
      broad: false,
    }));

    const result = await withDatabaseOperationMetrics(async (metrics) => {
      const outcome = await runDerivedDrainObligations(
        ctx.db,
        nonMealWrites,
        [],
        {
          markCoachingDirty: async () => false,
          requestCatchUp: async () => true,
        },
      );
      return { outcome, queryCount: metrics.queryCount };
    });

    expect(result.outcome.staleMealRecipes).toBe(0);
    expect(publishSpy).not.toHaveBeenCalled();
    // Only the Decision release check + stale-meal existence probe run; zero per-table TXs.
    expect(result.queryCount).toBeLessThanOrEqual(4);

    // A meal-affecting write (Product) still opens publishSnapshotPage once.
    publishSpy.mockClear();
    const productWrite = {
      table: "Product",
      ids: [crypto.randomUUID()],
      columns: [],
      broad: false,
    };
    await runDerivedDrainObligations(
      ctx.db,
      [...nonMealWrites, productWrite],
      [],
      {
        markCoachingDirty: async () => false,
        requestCatchUp: async () => true,
      },
    );
    expect(publishSpy).toHaveBeenCalledTimes(1);
  });
});
