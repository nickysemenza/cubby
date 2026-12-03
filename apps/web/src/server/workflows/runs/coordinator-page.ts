import { runEntityId } from "@cubby/schemas/identifiers";
import { importRunAgentIdentity } from "@cubby/schemas/import-run-agent";
import { purchaseAgentEvent } from "@cubby/schemas/purchase-import";
import { runStatusEnded } from "@cubby/schemas/run-work-progress";
import { z } from "zod";

import { quietHoursEnd } from "~/lib/household-date";
import { fundingResumeAt } from "~/server/ai/budget-window";
import { resumeFundingPausedRuns } from "~/server/ai/funding-wait";
import { getCoordinatorHostEnv } from "~/server/cf-env";
import type { Database } from "~/server/db/database";
import { deliverPurchaseDispatch } from "~/server/domains/purchase-agent/service/dispatch";
import { coordinatorEnvironment } from "~/server/domains/purchase-import/operations/agent-services";
import { readRun } from "~/server/domains/run/repo/ai-work-state";
import { pendingFundingResumeAt } from "~/server/domains/run/repo/execution-context";
import type { Claim, PassResult } from "~/server/kernel/api";
import { ClaimLapsedError } from "~/server/kernel/claim";
import { call, leased, runEffect } from "~/server/lib/effect-runtime";

// Leave the full ten-minute gateway deadline and room for settlement.
const SEND_WINDOW_MS = 2 * 60_000;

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
  const sendBefore = Date.now() + SEND_WINDOW_MS;
  const { drainAdmitted, ...cursor } = dispatchCursor.parse(raw);
  const env = getCoordinatorHostEnv();
  if (!env)
    throw new Error("Purchase dispatch host environment is unavailable");
  const pending: Promise<unknown>[] = [];
  const host = coordinatorEnvironment(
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
      sendBefore,
    },
  );
  const runId = runEntityId.parse(cursor.runId);
  const scope = await host.run(cursor.runId).loadScope();
  if (scope.purpose === "agent_work" && !drainAdmitted && quietHoursEnd())
    return { cursor, done: false, waitForDaylight: true };
  const next = {
    ...cursor,
    events: [],
    ...(drainAdmitted && { drainAdmitted }),
  };
  const nextAt = (at: number) =>
    new Date(Math.min(at, scope.cohortExpiresAt ?? Infinity));
  const expireIfDue = async () => {
    if (
      scope.cohortExpiresAt === undefined ||
      Date.now() < scope.cohortExpiresAt
    )
      return false;
    const { expireCohort } =
      await import("~/server/domains/purchase-import/operations/run-review");
    await expireCohort(db, runId, scope.generation);
    return true;
  };
  const stopOrPark = async (): Promise<PassResult | undefined> => {
    if (await expireIfDue())
      return { cursor: { ...cursor, events: [] }, done: true };
    const current = await readRun(db, runId);
    if (current && runStatusEnded(current.status))
      return { cursor: { ...cursor, events: [] }, done: true };
    if (
      current?.status !== "paused_auth" ||
      current.failureCode !== "execution_limit"
    )
      return;
    const at = await pendingFundingResumeAt(db, runId);
    if (!at) await resumeFundingPausedRuns(db);
    return {
      cursor: { ...cursor, events: [] },
      done: false,
      availableAt: nextAt((at ?? fundingResumeAt()).getTime()),
      waitCause: "funding",
    };
  };
  if (!(await claim.renew())) throw new ClaimLapsedError();
  if (await expireIfDue())
    return { cursor: { ...cursor, events: [] }, done: true };
  return runEffect(
    leased(
      30_000,
      [call(() => claim.renew())],
      call(async (): Promise<PassResult> => {
        for (const event of cursor.events) {
          await claim.fence(db);
          await deliverPurchaseDispatch(event, host);
        }
        const parked = await stopOrPark();
        if (parked) {
          await Promise.all(pending);
          return parked;
        }
        const coordinator = host.coordinator(
          importRunAgentIdentity(cursor.runId, scope.purpose),
        );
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
          cursor:
            outcome.state === "waiting" ? { ...cursor, events: [] } : next,
          done: false,
          ...(outcome.state === "waiting" && {
            availableAt: nextAt(outcome.at),
            waitCause: "in_flight",
          }),
        };
      }),
    ),
  );
}
