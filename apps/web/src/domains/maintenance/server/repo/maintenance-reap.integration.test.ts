import type { RunId } from "@cubby/schemas/identifiers";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { admitMaintenancePass } from "~/domains/maintenance/server/repo/maintenance-run";
import { getDb } from "~/server/db/helpers/core";
import { run } from "~/server/db/schema";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";

const HOUR_MS = 60 * 60_000;

describe("maintenance stale Run reaper", () => {
  const ctx = withTestDb();

  async function hostedRun(ageMs: number): Promise<RunId> {
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "sweep",
      trigger: "manual",
      status: "running",
    });
    await getDb(ctx.db)
      .update(run)
      .set({ updatedAt: new Date(Date.now() - ageMs), heartbeatAt: null })
      .where(eq(run.id, id));
    return id;
  }

  const readRun = async (id: RunId) =>
    (
      await getDb(ctx.db)
        .select({ status: run.status, failureCode: run.failureCode })
        .from(run)
        .where(eq(run.id, id))
    )[0];

  it("fails only running Runs with no update for more than six hours", async () => {
    const fresh = await hostedRun(HOUR_MS);
    const abandoned = await hostedRun(8 * HOUR_MS);

    await admitMaintenancePass(ctx.db, ctx.actor, "manual");

    expect(await readRun(fresh)).toEqual({
      status: "running",
      failureCode: null,
    });
    expect(await readRun(abandoned)).toEqual({
      status: "failed",
      failureCode: "stale_run_reaped",
    });
  });

  it("preserves running Runs waiting on a scheduled rate-limit or quiet-hours wake", async () => {
    const waiting = await hostedRun(8 * HOUR_MS);
    const futureWait = new Date(Date.now() + 2 * HOUR_MS).toISOString();
    await getDb(ctx.db)
      .update(run)
      .set({
        failureCode: "rate_limited",
        progress: sql`jsonb_build_object('attempt', 1, 'waitingUntil', ${futureWait}::text)`,
        updatedAt: new Date(Date.now() - 8 * HOUR_MS),
        heartbeatAt: null,
      })
      .where(eq(run.id, waiting));

    const expiredWait = await hostedRun(14 * HOUR_MS);
    const pastWait = new Date(Date.now() - 8 * HOUR_MS).toISOString();
    await getDb(ctx.db)
      .update(run)
      .set({
        failureCode: "rate_limited",
        progress: sql`jsonb_build_object('attempt', 1, 'waitingUntil', ${pastWait}::text)`,
        updatedAt: new Date(Date.now() - 14 * HOUR_MS),
        heartbeatAt: null,
      })
      .where(eq(run.id, expiredWait));

    await admitMaintenancePass(ctx.db, ctx.actor, "manual");

    expect(await readRun(waiting)).toEqual({
      status: "running",
      failureCode: "rate_limited",
    });
    expect(await readRun(expiredWait)).toEqual({
      status: "failed",
      failureCode: "stale_run_reaped",
    });
  });
});
