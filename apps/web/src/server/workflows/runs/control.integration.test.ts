import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { run } from "~/server/db/schema";

import { controlWorkflowRun } from "./control";

describe("controlWorkflowRun pause race guard", () => {
  const ctx = withTestDb();

  it("refuses to pause a Run that completed concurrently before the pause UPDATE runs", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "sweep",
      trigger: "manual",
      status: "running",
    });
    const [created] = await getDb(ctx.db)
      .select({ shortcode: run.shortcode })
      .from(run)
      .where(eq(run.id, runId));
    if (!created) throw new Error("Expected created Run");

    let releaseLock!: () => void;
    let lockTxDone!: Promise<void>;
    const lockAcquired = new Promise<void>((resolve) => {
      // Hold FOR NO KEY UPDATE on the Run while controlWorkflowRun reads status = 'running'
      // (its initial SELECT is unlocked) and blocks waiting on the row lock for its UPDATE.
      lockTxDone = withTransactionDatabase(ctx.db, async (tx) => {
        await getDb(tx)
          .select({ id: run.id })
          .from(run)
          .where(eq(run.id, runId))
          .for("no key update");
        resolve();
        await new Promise<void>((resolve) => {
          releaseLock = resolve;
        });
        await getDb(tx)
          .update(run)
          .set({ status: "completed", endedAt: new Date() })
          .where(eq(run.id, runId));
      });
    });

    await lockAcquired;

    const pauseResult = controlWorkflowRun(
      ctx.db,
      ctx.actor,
      { runPublicId: created.shortcode, action: "pause" },
      "sweep",
    ).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    // Allow controlWorkflowRun's initial SELECT to complete and reach the blocked UPDATE.
    await new Promise((resolve) => setTimeout(resolve, 100));
    releaseLock();
    await lockTxDone;

    const settled = await pauseResult;
    expect(settled).toMatchObject({
      ok: false,
      error: {
        reason: "RUN_CONTROL_REFUSED",
        message: "Run is no longer running",
      },
    });

    const [after] = await getDb(ctx.db)
      .select({ status: run.status })
      .from(run)
      .where(eq(run.id, runId));
    expect(after?.status).toBe("completed");
  });
});
