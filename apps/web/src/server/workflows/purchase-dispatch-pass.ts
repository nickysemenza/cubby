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
import { definePass, startPass } from "~/server/kernel/api";
import { ClaimLapsedError } from "~/server/kernel/claim";

/** Slot release already has a fenced publication transaction. */
export async function signalDaytimeAgentAdmission(tx: Database) {
  if (quietHoursEnd()) return;
  const { agentAdmissionPass } = await import("./purchase-discovery-pass");
  await startPass(tx, agentAdmissionPass);
}

const dispatchCursor = z.object({
  runId: z.uuid(),
  events: z.array(purchaseAgentEvent).default([]),
  drainAdmitted: z.literal(true).optional(),
});

/** Six live coordinators, including their model turns, tools and lifecycle work. */
export const purchaseDispatchPass = definePass({
  name: "purchase.dispatch",
  separateFromDrain: true,
  claimLimit: { partition: "household.agent-turns", slots: 6 },
  afterFailure: signalDaytimeAgentAdmission,
  async run(db, raw, claim) {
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
    let renewAssignmentsAt = 0;
    const expired = () =>
      scope.cohortExpiresAt !== undefined &&
      Date.now() >= scope.cohortExpiresAt;
    async function releaseExpiredCohort() {
      const { expireCohort } =
        await import("~/server/domains/purchase-import/operations/run-review");
      await expireCohort(db, runId, scope.generation);
    }
    async function renewAssignments() {
      if (expired()) {
        await releaseExpiredCohort();
        return;
      }
      if (
        scope.purpose !== "agent_work" ||
        (!drainAdmitted && quietHoursEnd()) ||
        Date.now() < renewAssignmentsAt
      )
        return;
      renewAssignmentsAt = Date.now() + 10 * 60_000;
      const { renewCohortLeases } =
        await import("~/server/domains/run/repo/member-session");
      await renewCohortLeases(db, runId);
    }
    const heartbeat = setInterval(() => {
      void claim
        .renew()
        .then(async (live) => {
          if (live) await renewAssignments();
        })
        .catch(() => {
          // SILENT: the next dispatch fence checks ownership.
          renewAssignmentsAt = 0;
        });
    }, 30_000);
    try {
      await claim.fence(db);
      if (expired()) {
        await releaseExpiredCohort();
        return { cursor, done: true, publish: signalDaytimeAgentAdmission };
      }
      await renewAssignments();
      for (const event of cursor.events) {
        await claim.fence(db);
        await deliverPurchaseDispatch(event, host);
      }
      for (;;) {
        if (!(await claim.renew())) throw new ClaimLapsedError();
        if (expired()) {
          await releaseExpiredCohort();
          return {
            cursor: { runId: cursor.runId, events: [] },
            done: true,
            publish: signalDaytimeAgentAdmission,
          };
        }
        const current = await readRun(db, runId);
        if (current && runStatusEnded(current.status))
          return {
            cursor: { runId: cursor.runId, events: [] },
            done: true,
            publish: signalDaytimeAgentAdmission,
          };
        if (
          current?.status === "paused_auth" &&
          current.failureCode === "execution_limit"
        ) {
          const until = await pendingFundingResumeAt(db, runId);
          if (!until) {
            await (
              await import("~/server/ai/funding-wait")
            ).resumeFundingPausedRuns(db);
            return {
              cursor,
              done: false,
              availableAt: new Date(),
              publish: signalDaytimeAgentAdmission,
            };
          }
          return {
            cursor: { runId: cursor.runId, events: [] },
            done: false,
            availableAt: until ?? new Date(Date.now() + 60_000),
            waitCause: "funding",
            publish: signalDaytimeAgentAdmission,
          };
        }
        const working = await coordinator.work(host.claim);
        await Promise.all(pending.splice(0));
        if (working === "quiet_hours")
          return {
            cursor: { ...cursor, events: [] },
            done: false,
            waitForDaylight: true,
          };
        if (working !== true) {
          const stopped = await readRun(db, runId);
          const nextCursor = { runId: cursor.runId, events: [] };
          if (
            stopped?.status === "paused_auth" &&
            stopped.failureCode === "execution_limit"
          )
            return {
              cursor: nextCursor,
              done: false,
              availableAt:
                (await pendingFundingResumeAt(db, runId)) ?? new Date(),
              waitCause: "funding",
              publish: signalDaytimeAgentAdmission,
            };
          if (typeof working === "object")
            return {
              cursor: nextCursor,
              done: false,
              availableAt: new Date(working.availableAt),
              waitCause: "in_flight",
              publish: signalDaytimeAgentAdmission,
            };
          return {
            cursor: nextCursor,
            done: true,
            publish: signalDaytimeAgentAdmission,
          };
        }
        await new Promise((resolve) => setTimeout(resolve, 5_000));
      }
    } finally {
      clearInterval(heartbeat);
    }
  },
});
