import type { RunId } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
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
