import { runEntityId } from "@cubby/schemas/identifiers";
import { importRunAgentIdentity } from "@cubby/schemas/import-run-agent";
import { purchaseAgentEvent } from "@cubby/schemas/purchase-import";
import { runStatusEnded } from "@cubby/schemas/run-work-progress";
import { z } from "zod";

import { quietHoursEnd } from "~/lib/household-date";
import { getPurchaseDispatchHostEnv } from "~/server/cf-env";
import type { Database } from "~/server/db/database";
import { deliverPurchaseDispatch } from "~/server/domains/purchase-agent/service/dispatch";
import { purchaseDispatchEnvironment } from "~/server/domains/purchase-import/operations/agent-services";
import { readRun } from "~/server/domains/run/repo/ai-work-state";
import { pendingFundingResumeAt } from "~/server/domains/run/repo/execution-context";
import { type Claim, type PassResult } from "~/server/kernel/api";

const dispatchCursor = z.object({
  runId: z.uuid(),
  events: z.array(purchaseAgentEvent).default([]),
  drainAdmitted: z.literal(true).optional(),
  coordinator: z.literal(true),
});

/** Advance one coordinator slice under the same Run Pass as other execution. */
export async function runCoordinatorPage(
  db: Database,
  raw: unknown,
  claim: Claim,
): Promise<PassResult> {
  const { drainAdmitted, ...cursor } = dispatchCursor.parse(raw);
  const env = getPurchaseDispatchHostEnv();
  if (!env)
    throw new Error("Purchase dispatch host environment is unavailable");
  const pending: Promise<unknown>[] = [];
  const host = purchaseDispatchEnvironment(
    env,
    {
      waitUntil: (work) => {
        pending.push(work);
      },
    },
    {
      token: claim.token,
      workClass: claim.workClass,
      drainAdmitted,
    },
  );
  const runId = runEntityId.parse(cursor.runId);
  const scope = await host.run(cursor.runId).loadScope();
  if (scope.purpose === "agent_work" && !drainAdmitted && quietHoursEnd())
    return { cursor, done: false, waitForDaylight: true };
  const coordinator = host.coordinator(
    importRunAgentIdentity(cursor.runId, scope.purpose),
  );
  for (const event of cursor.events) {
    await claim.fence(db);
    await deliverPurchaseDispatch(event, host);
  }
  const next = {
    ...cursor,
    events: [],
    ...(drainAdmitted && { drainAdmitted }),
  };
  const stopOrPark = async (): Promise<PassResult | undefined> => {
    const current = await readRun(db, runId);
    if (current && runStatusEnded(current.status))
      return { cursor: { ...cursor, events: [] }, done: true };
    if (
      current?.status !== "paused_auth" ||
      current.failureCode !== "execution_limit"
    )
      return;
    const at = await pendingFundingResumeAt(db, runId);
    if (!at) {
      await (
        await import("~/server/ai/funding-wait")
      ).resumeFundingPausedRuns(db);
      return { cursor: next, done: false };
    }
    return {
      cursor: { ...cursor, events: [] },
      done: false,
      availableAt: at,
      waitCause: "funding",
    };
  };
  const parked = await stopOrPark();
  if (parked) {
    await Promise.all(pending);
    return parked;
  }
  const outcome = await coordinator.work(host.claim);
  await Promise.all(pending);
  const paused = await stopOrPark();
  if (paused) return paused;
  if (outcome.state === "daylight")
    return {
      cursor: { ...cursor, events: [] },
      done: false,
      waitForDaylight: true,
    };
  if (outcome.state === "idle")
    return { cursor: { ...cursor, events: [] }, done: true };
  return {
    cursor: outcome.state === "waiting" ? { ...cursor, events: [] } : next,
    done: false,
    ...(outcome.state === "waiting" && {
      availableAt: new Date(outcome.at),
      waitCause: "in_flight",
    }),
  };
}
