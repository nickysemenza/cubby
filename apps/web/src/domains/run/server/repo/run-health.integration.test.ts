import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { getDb } from "~/server/db/helpers/core";
import { run, runStep } from "~/server/db/schema";

import { ensureRun } from "./ensure-run";
import { readRunHealthRows } from "./run-health";
import { readRunRollups, runStalledSql } from "./run-rollup";

const ctx = withTestDb();

it("surfaces a rate-limited Shop backfill's own retry ahead of its step timer", async () => {
  const client = getDb(ctx.db);
  const input = { kind: "shop_sync", mode: "backfill", scope: "all" } as const;
  const id = await ensureRun(ctx.db, ctx.actor, {
    purpose: "shop_sync",
    trigger: "manual",
    input,
    execution: false,
  });
  const now = new Date();
  const waitingUntil = new Date(now.getTime() + 10 * 60_000).toISOString();
  const stepUntil = new Date(now.getTime() + 20 * 60_000);
  await client.insert(runStep).values({
    runId: id,
    key: "synthetic",
    label: "Synthetic backstop",
    position: 0,
    state: "waiting",
    pausedUntil: stepUntil,
  });
  const active = {
    status: "running",
    purpose: "shop_sync",
    input,
    failureCode: "rate_limited",
    progress: { attempt: 1, waitingUntil },
    heartbeatAt: new Date(now.getTime() - 60 * 60_000),
    routine: false,
  } as const;
  const setRun = (values: Partial<typeof run.$inferInsert>) =>
    client
      .update(run)
      .set({ ...active, ...values })
      .where(eq(run.id, id));
  const healthWait = async () =>
    (await readRunHealthRows(ctx.db, id, now)).waitingOn;
  const rollup = async () => (await readRunRollups(ctx.db, [id], now))[0];
  const matchesStalledFilter = async () =>
    (
      await client
        .select({ id: run.id })
        .from(run)
        .where(and(eq(run.id, id), runStalledSql({ now })))
    ).length > 0;
  await setRun({});
  expect(await matchesStalledFilter()).toBe(false);
  expect(await healthWait()).toEqual({
    cause: "shop_rate_limited",
    until: waitingUntil,
    detail: "Waiting for Shop",
  });
  expect(await rollup()).toMatchObject({
    stalled: false,
    waitingOn: {
      reason: "rate_limit",
      etaAt: waitingUntil,
      errorClass: "shop_rate_limited",
    },
  });
  await setRun({ progress: { attempt: 1, waitingUntil: now.toISOString() } });
  expect(await matchesStalledFilter()).toBe(true);

  for (const change of [
    { progress: { attempt: 1, waitingUntil: now.toISOString() } },
    { progress: { attempt: 1, waitingUntil: "2026-02-31T00:00:00.000Z" } },
    { progress: { attempt: 1 } },
    { failureCode: null },
    { input: { kind: "shop_sync", mode: "incremental" } },
    { status: "paused" },
    { purpose: "ai_suggest" },
  ] satisfies Partial<typeof run.$inferInsert>[]) {
    await setRun(change);
    expect(await healthWait()).toMatchObject({
      cause: "timer",
      until: stepUntil.toISOString(),
    });
    expect((await rollup())?.waitingOn?.reason).not.toBe("rate_limit");
  }
});

it("includes routine step history while the current run is active", async () => {
  const client = getDb(ctx.db);
  const input = { purpose: "ai_suggest", trigger: "manual" } as const;
  const prior = await ensureRun(ctx.db, ctx.actor, {
    ...input,
    status: "completed",
  });
  const anchor = await ensureRun(ctx.db, ctx.actor, input);
  const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds));
  await client
    .update(run)
    .set({ createdAt: at(0), startedAt: at(0), endedAt: at(9), routine: true })
    .where(eq(run.id, prior));
  await client
    .update(run)
    .set({ createdAt: at(10), startedAt: at(10) })
    .where(eq(run.id, anchor));
  await client.insert(runStep).values(
    [
      { runId: prior, startedAt: at(1), endedAt: at(3) },
      { runId: anchor, startedAt: at(11), endedAt: at(15) },
    ].map((step) => ({
      ...step,
      key: "synthetic",
      label: "Synthetic step",
      position: 0,
      state: "done" as const,
    })),
  );

  const active = await readRunHealthRows(ctx.db, anchor, at(16));
  expect(active.passes).toMatchObject([
    { key: "synthetic", sampleCount: 2, p50DurationMs: 3_000 },
  ]);

  await client
    .update(run)
    .set({ status: "completed", endedAt: at(16), routine: false })
    .where(eq(run.id, anchor));
  const ended = await readRunHealthRows(ctx.db, anchor, at(17));
  expect(ended.passes).toMatchObject([
    { key: "synthetic", sampleCount: 1, p50DurationMs: 4_000 },
  ]);
});

it("does not call a Run with a recorded deferral stuck before its deadline", async () => {
  const client = getDb(ctx.db);
  const id = await ensureRun(ctx.db, ctx.actor, {
    purpose: "sweep",
    trigger: "manual",
    status: "running",
  });
  const now = new Date();
  const stalled = async (at: Date) => ({
    filter:
      (
        await client
          .select({ id: run.id })
          .from(run)
          .where(and(eq(run.id, id), runStalledSql({ now: at })))
      ).length > 0,
    rollup: (await readRunRollups(ctx.db, [id], at))[0]?.stalled,
  });
  const deferredUntil = new Date(now.getTime() + 3 * 60 * 60_000);
  const stale = {
    heartbeatAt: new Date(now.getTime() - 60 * 60_000),
    startedAt: new Date(now.getTime() - 60 * 60_000),
  };
  await client
    .update(run)
    .set({ ...stale, progress: { attempt: 1 } })
    .where(eq(run.id, id));
  expect(await stalled(now)).toEqual({ filter: true, rollup: true });
  await client
    .update(run)
    .set({
      ...stale,
      progress: { attempt: 1, deferredUntil: deferredUntil.toISOString() },
    })
    .where(eq(run.id, id));
  expect(await stalled(now)).toEqual({ filter: false, rollup: false });
  expect(await stalled(new Date(deferredUntil.getTime() + 1))).toEqual({
    filter: true,
    rollup: true,
  });
});
