import { sql } from "drizzle-orm";
import { createPostgresPool } from "tooling/db/postgres-pool";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { tracePool } from "~/server/db/db-pg-tracing";
import { derivedWriteOpSchema } from "~/server/db/derived-write-schema";
import { unwrapDb } from "~/server/db/helpers/core";
import { loadStoredDerived } from "~/server/generic/derived/repo/read";
import { readCapturedWrites } from "~/server/generic/derived/repo/write-capture";
import {
  drainDerivedWrites,
  FENCE_SWEEP_HANDOFF_MS,
} from "~/server/generic/derived/service/drain";
import {
  readDerivedRecomputeStatus,
  recoverStrandedSweeps,
} from "~/server/generic/derived/service/recompute-status";
import { insertManyWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import { derivedComputes } from "~/server/workflows/derived-computes";

describe("derived write drain", () => {
  const ctx = withTestDb("mcp");
  let queue: ReturnType<typeof captureBackgroundQueue>;
  beforeEach(() => {
    queue = captureBackgroundQueue();
  });
  afterEach(() => queue.restore());

  const project = (suffix: string) =>
    insertFieldsFixture(ctx.db, "project", {
      name: "Synthetic " + suffix,
      costEstimate: 100,
    });
  const drainAll = async () => {
    await queue.drain(ctx.db, { maxTasks: 1000 });
    queue.messages.length = 0;
  };
  const read = async (id: string) => {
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
  const drainWakes = () =>
    queue.messages.filter(
      (message) => "kind" in message && message.kind === "derived_drain",
    ).length;
  const change = (id: string, estimate: number) =>
    unwrapDb(ctx.db).execute(
      sql`UPDATE "Project" SET "costEstimate" = ${estimate} WHERE id = ${id}::uuid`,
    );

  it("keeps the wake for a write before ROLLBACK WORK TO SAVEPOINT", async () => {
    const item = await project("savepoint");
    await drainAll();
    expect(await read(item.id)).toEqual({ estimate: 100, stale: false });
    const db = unwrapDb(ctx.db);
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`UPDATE "Project" SET "costEstimate" = 200 WHERE id = ${item.id}::uuid`,
      );
      await tx.execute(sql`SAVEPOINT later`);
      await tx.execute(sql`ROLLBACK WORK TO SAVEPOINT later`);
    });
    const result = {
      captured: (await readCapturedWrites(ctx.db, 100)).filter(
        (row) => row.table === "Project",
      ).length,
      wakes: drainWakes(),
      ...(await read(item.id)),
    };
    expect(result).toEqual({
      captured: 1,
      wakes: 1,
      estimate: 100,
      stale: true,
    });
  });

  it("does not wake for a simple query that rolls back its own write", async () => {
    const item = await project("rollback batch");
    await drainAll();
    const pool = tracePool(
      createPostgresPool({ connectionString: ctx.databaseUrl }),
      "strong",
    );
    try {
      const client = await pool.connect();
      try {
        await client.query(
          `BEGIN; UPDATE "Project" SET "costEstimate" = 200 WHERE id = '${item.id}'::uuid; ROLLBACK`,
        );
      } finally {
        client.release();
      }
      const result = {
        captured: (await readCapturedWrites(ctx.db, 100)).length,
        wakes: drainWakes(),
        ...(await read(item.id)),
      };
      expect(result).toEqual({
        captured: 0,
        wakes: 0,
        estimate: 100,
        stale: false,
      });
    } finally {
      await pool.end();
    }
  });

  it("keeps a broad update stale while the queued sweep has not run", async () => {
    const item = await project("broad target");
    await insertManyWithShortcode(
      ctx.db,
      "project",
      Array.from({ length: 250 }, (_, index) => ({
        name: "Synthetic broad " + index,
        costEstimate: 100,
      })),
    );
    await drainAll();
    expect(await read(item.id)).toEqual({ estimate: 100, stale: false });
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "Project" SET "costEstimate" = 200`,
    );
    expect(await read(item.id)).toEqual({ estimate: 100, stale: true });
    await queue.drain(ctx.db, { maxTasks: 1 });
    const result = {
      sweepPending: queue.messages.some(
        (message) =>
          "kind" in message &&
          message.kind === "derived_target_sweep" &&
          "target" in message &&
          message.target === "project.rollups",
      ),
      ...(await read(item.id)),
    };
    await drainAll();
    expect(result).toEqual({ sweepPending: true, estimate: 100, stale: true });
  }, 60000);

  it("does not let an expired drain overwrite the replacement drain's result", async () => {
    const item = await project("lease expiry");
    await drainAll();
    const compute = derivedComputes["project.rollups"];
    if (typeof compute !== "function")
      throw new Error("Expected the project rollup compute");
    const prepared = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    await change(item.id, 200);
    const older = drainDerivedWrites(ctx.db, {
      ...derivedComputes,
      "project.rollups": async (db, ids) => {
        const result = await compute(db, ids);
        prepared.resolve();
        await resume.promise;
        return result;
      },
    });
    let intermediate: Awaited<ReturnType<typeof read>>;
    try {
      await Promise.race([
        prepared.promise,
        older.then(() => {
          throw new Error("No project rollup preparation");
        }),
      ]);
      await unwrapDb(ctx.db).execute(
        sql`UPDATE "DerivedDrain" SET "leasedUntil" = now() - interval '1 second'`,
      );
      await change(item.id, 300);
      await drainDerivedWrites(ctx.db, derivedComputes);
      intermediate = await read(item.id);
    } finally {
      resume.resolve();
      await older;
    }
    expect(intermediate).toEqual({ estimate: 300, stale: false });
    const result = {
      captured: (await readCapturedWrites(ctx.db, 100)).length,
      ...(await read(item.id)),
    };
    expect(result).toEqual({ captured: 0, estimate: 300, stale: false });
  });

  it("re-requests only overdue sweeps no chain is running and reports their age", async () => {
    const request = (target: string, minutesAgo: number) =>
      unwrapDb(ctx.db).execute(
        sql`INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, "dirtyAt")
          VALUES (${`sweep:${target}`}, '00000000-0000-0000-0000-000000000000'::uuid, ${derivedWriteOpSchema.enum.sweep}, now() - make_interval(mins => ${minutesAgo}))`,
      );
    await request("synthetic.stranded", 45);
    await request("synthetic.running", 45);
    await request("synthetic.fresh", 1);
    queue.messages.length = 0;
    const recovered = await recoverStrandedSweeps(
      ctx.db,
      async (target) => target === "synthetic.running",
    );
    const status = await readDerivedRecomputeStatus(ctx.db, null);
    expect({
      recovered: recovered.filter((target) => target.startsWith("synthetic.")),
      enqueued: queue.messages.flatMap((message) =>
        "kind" in message &&
        message.kind === "derived_target_sweep" &&
        "target" in message
          ? [message.target]
          : [],
      ),
      sweeps: status.sweeps
        .filter((sweep) => sweep.target.startsWith("synthetic."))
        .map(
          (sweep) =>
            [sweep.target, Math.round(sweep.oldestAgeMs / 60_000)] as const,
        )
        .toSorted((a, b) => a[0].localeCompare(b[0]) || a[1] - b[1]),
      health: status.health,
    }).toEqual({
      recovered: ["synthetic.stranded"],
      enqueued: ["synthetic.stranded"],
      sweeps: [
        ["synthetic.fresh", 1],
        ["synthetic.running", 45],
        ["synthetic.stranded", 45],
      ],
      health: "warning",
    });
  });

  it("escalates an aged fenced declaration to a by-ID sweep instead of retaining all contributing rows", async () => {
    const aged = await project("aged fence target");
    const bystander = await project("aged fence bystander");
    await drainAll();
    expect(await read(aged.id)).toEqual({ estimate: 100, stale: false });
    expect(await read(bystander.id)).toEqual({ estimate: 100, stale: false });

    const baseCompute = derivedComputes["project.rollups"];
    if (typeof baseCompute !== "function")
      throw new Error("Expected the project rollup compute");
    const prepared = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();

    await change(aged.id, 200);
    await change(bystander.id, 250);
    // Age captured rows past FENCE_SWEEP_HANDOFF_MS to simulate sustained write contention.
    const agedSeconds = Math.ceil(FENCE_SWEEP_HANDOFF_MS / 1_000) + 5;
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "DerivedDirtyTarget"
        SET "dirtyAt" = now() - make_interval(secs => ${agedSeconds})
        WHERE compute = 'table:Project'`,
    );

    const draining = drainDerivedWrites(ctx.db, {
      ...derivedComputes,
      "project.rollups": async (db, ids) => {
        const result = await baseCompute(db, ids);
        prepared.resolve();
        await resume.promise;
        return result;
      },
    });
    let outcome: Awaited<ReturnType<typeof drainDerivedWrites>>;
    try {
      await Promise.race([
        prepared.promise,
        draining.then(() => {
          throw new Error("Drain finished before project.rollups paused");
        }),
      ]);
      // Concurrent write advances only `aged`, fencing `project.rollups`.
      await change(aged.id, 300);
    } finally {
      resume.resolve();
      outcome = await draining;
    }

    // Aged fenced declaration escalates to a by-ID sweep, retiring unchanged `bystander`
    // while preserving the concurrently advanced `aged` row for the next drain.
    expect(outcome.fenced).toEqual([]);
    expect(outcome.broad).toContain("project.rollups");
    expect(outcome.drained).toBe(2);
    expect(outcome.more).toBe(true);
    expect(
      queue.messages.some(
        (message) =>
          "kind" in message &&
          message.kind === "derived_target_sweep" &&
          "target" in message &&
          message.target === "project.rollups",
      ),
    ).toBe(true);
    const remaining = await readCapturedWrites(ctx.db, 100);
    expect(remaining.map((row) => row.entityId)).toEqual([aged.id]);

    // Running queued sweeps and follow-up drain converges both records cleanly.
    await drainAll();
    expect(await read(aged.id)).toEqual({ estimate: 300, stale: false });
    expect(await read(bystander.id)).toEqual({ estimate: 250, stale: false });
    expect(await readCapturedWrites(ctx.db, 100)).toEqual([]);
  });
});
