import type { RunId } from "@cubby/schemas/identifiers";
import type { ActiveRunSummary } from "@cubby/schemas/provider-gate";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { setCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import { run } from "~/server/db/schema";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { HouseholdMachineryFake } from "~/server/testing/household-machinery";

import { admitMaintenancePass } from "./maintenance-run";

const HOUR_MS = 60 * 60_000;

describe("maintenance stale Run reaper", () => {
  const ctx = withTestDb();
  let machinery: HouseholdMachineryFake;
  let cancels: string[];

  beforeEach(() => {
    machinery = new HouseholdMachineryFake();
    cancels = [];
    const runStubFor = (name: string) =>
      fromPartial({
        start: async () => ({ status: "running", memberRequested: true }),
        promote: async () => ({ status: "running" }),
        cancel: async () => {
          cancels.push(name);
          return { status: "empty" };
        },
        state: async () => ({ status: "empty" }),
      });
    setCfEnv(
      fromPartial<Env>({
        HOUSEHOLD_MACHINERY: machinery.namespace,
        RUN: {
          idFromName: (name: string) =>
            name as unknown as ReturnType<Env["RUN"]["idFromName"]>,
          get: (id: ReturnType<Env["RUN"]["idFromName"]>) =>
            runStubFor(String(id)),
          getByName: (name: string) => runStubFor(name),
        },
      }),
    );
  });
  afterEach(() => {
    setCfEnv(undefined);
  });

  async function staleHostedRun(): Promise<RunId> {
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "sweep",
      trigger: "manual",
      status: "running",
    });
    const stale = new Date(Date.now() - 8 * HOUR_MS);
    await getDb(ctx.db)
      .update(run)
      .set({ updatedAt: stale, heartbeatAt: null })
      .where(eq(run.id, id));
    return id;
  }

  function waitingSummary(
    runId: RunId,
    updatedAt: number,
    retryAt: number,
  ): ActiveRunSummary {
    return {
      runId,
      shortcode: null,
      purpose: "sweep",
      status: "waiting",
      waitingCause: "rate_limited",
      waitingGateKey: "shop:synthetic",
      waitingDetail: null,
      retryAt: new Date(retryAt).toISOString(),
      yieldedToDaylight: false,
      updatedAt: new Date(updatedAt).toISOString(),
      finishedAt: null,
    };
  }

  const readRun = async (id: RunId) =>
    (
      await getDb(ctx.db)
        .select({ status: run.status, failureCode: run.failureCode })
        .from(run)
        .where(eq(run.id, id))
    )[0];

  // A RunDO parked on a long provider wait writes nothing to Neon; its actor,
  // not the Run row's age, says whether it is alive. A reaped hosted Run stops
  // its actor and leaves no live HouseholdMachinery summary behind.
  it("spares hosted Runs whose actor is waiting and fully stops the ones it reaps", async () => {
    const now = Date.now();
    const waiting = await staleHostedRun();
    const abandoned = await staleHostedRun();
    await machinery.upsertRun(
      waitingSummary(waiting, now - 7 * HOUR_MS, now + HOUR_MS),
    );
    await machinery.upsertRun(
      waitingSummary(abandoned, now - 8 * HOUR_MS, now - 7 * HOUR_MS),
    );

    await admitMaintenancePass(ctx.db, ctx.actor, "manual");

    expect(await readRun(waiting)).toEqual({
      status: "running",
      failureCode: null,
    });
    expect(await readRun(abandoned)).toEqual({
      status: "failed",
      failureCode: "stale_run_reaped",
    });
    expect(cancels).toEqual([abandoned]);
    const live = await machinery.listRuns({ includeFinished: false });
    expect(live.map((summary) => summary.runId)).not.toContain(abandoned);
    expect(await machinery.getRun(abandoned)).toMatchObject({
      status: "cancelled",
      waitingCause: null,
    });
  });
});
