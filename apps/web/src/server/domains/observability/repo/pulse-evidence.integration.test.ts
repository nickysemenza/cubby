import type { RunId } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, expect, it } from "vitest";

import { setCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import { run } from "~/server/db/schema";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { HouseholdMachineryFake } from "~/server/testing/household-machinery";

import { pulseFacts } from "./pulse-evidence";

const ctx = withTestDb();

afterEach(() => {
  setCfEnv(undefined);
});

// A Run that ended in Neon while its actor's summary still reads as waiting
// is not work that is retrying.
it("counts only retrying Runs that are still live in Neon", async () => {
  const machinery = new HouseholdMachineryFake();
  setCfEnv(fromPartial<Env>({ HOUSEHOLD_MACHINERY: machinery.namespace }));
  const now = new Date();
  const waitingRun = async (): Promise<RunId> => {
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "sweep",
      trigger: "manual",
      status: "running",
    });
    await machinery.upsertRun({
      runId: id,
      shortcode: null,
      purpose: "sweep",
      status: "waiting",
      waitingCause: "rate_limited",
      waitingGateKey: "shop:synthetic",
      waitingDetail: null,
      retryAt: new Date(now.getTime() + 60 * 60_000).toISOString(),
      yieldedToDaylight: false,
      updatedAt: now.toISOString(),
      finishedAt: null,
    });
    return id;
  };
  await waitingRun();
  const reaped = await waitingRun();
  await getDb(ctx.db)
    .update(run)
    .set({ status: "failed", failureCode: "stale_run_reaped", endedAt: now })
    .where(eq(run.id, reaped));

  const facts = await pulseFacts(ctx.db, null, now);

  expect(facts.retryingCount).toBe(1);
});

// A hosted Run whose actor is waiting out a rate limit is live work even
// after its Neon heartbeat goes quiet; one the actor no longer vouches for
// is stalled.
it("does not count Runs HouseholdMachinery reports as waiting as stalled", async () => {
  const machinery = new HouseholdMachineryFake();
  setCfEnv(fromPartial<Env>({ HOUSEHOLD_MACHINERY: machinery.namespace }));
  // Read an hour ahead so every Run's heartbeat is past the stale grace.
  const now = new Date(Date.now() + 60 * 60_000);
  const runningRun = () =>
    ensureRun(ctx.db, ctx.actor, {
      purpose: "sweep",
      trigger: "manual",
      status: "running",
    });
  const summary = (runId: RunId, retryAt: Date) => ({
    runId,
    shortcode: null,
    purpose: "sweep" as const,
    status: "waiting" as const,
    waitingCause: "rate_limit" as const,
    waitingGateKey: "shop:synthetic",
    waitingDetail: null,
    retryAt: retryAt.toISOString(),
    yieldedToDaylight: false,
    updatedAt: new Date(now.getTime() - 50 * 60_000).toISOString(),
    finishedAt: null,
  });

  const waiting = await runningRun();
  await machinery.upsertRun(
    summary(waiting, new Date(now.getTime() + 3 * 60 * 60_000)),
  );
  const expired = await runningRun();
  await machinery.upsertRun(
    summary(expired, new Date(now.getTime() - 30 * 60_000)),
  );
  await runningRun();

  const facts = await pulseFacts(ctx.db, null, now);

  expect(facts.activeRuns).toBe(3);
  expect(facts.stalledRuns).toBe(2);
  expect(facts.retryingCount).toBe(2);
});
