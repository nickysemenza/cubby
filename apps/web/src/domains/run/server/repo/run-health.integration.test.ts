import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { getDb } from "~/server/db/helpers/core";
import { run, runStep } from "~/server/db/schema";

import { ensureRun } from "./ensure-run";
import { readRunHealthRows } from "./run-health";

const ctx = withTestDb();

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
