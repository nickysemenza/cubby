import { runEntityId } from "@cubby/schemas/identifiers";
import { importRunAgentIdentity } from "@cubby/schemas/import-run-agent";
import { purchaseAgentEvent } from "@cubby/schemas/purchase-import";
import { z } from "zod";

import { getPurchaseDispatchHostEnv } from "~/server/cf-env";
import { deliverPurchaseDispatch } from "~/server/domains/purchase-agent/service/dispatch";
import { purchaseDispatchEnvironment } from "~/server/domains/purchase-import/operations/agent-services";
import { readRun } from "~/server/domains/run/repo/ai-work-state";
import { pendingFundingResumeAt } from "~/server/domains/run/repo/execution-context";
import { runPassMemberRequested } from "~/server/domains/run/repo/run-execution";
import { definePass } from "~/server/kernel/api";
import { ClaimLapsedError } from "~/server/kernel/claim";

const dispatchCursor = z.object({
  runId: z.uuid(),
  events: z.array(purchaseAgentEvent).default([]),
});

/** Six live coordinators, including their model turns, tools and lifecycle work. */
export const purchaseDispatchPass = definePass({
  name: "purchase.dispatch",
  window: "run",
  claimLimit: { partition: "household.agent-turns", slots: 6 },
  async run(db, raw, claim) {
    const cursor = dispatchCursor.parse(raw);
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
      claim.token,
    );
    const runId = runEntityId.parse(cursor.runId);
    const scope = await host.run(cursor.runId).loadScope();
    const coordinator = host.coordinator(
      importRunAgentIdentity(cursor.runId, scope.purpose),
    );
    const token = claim.token;
    const heartbeat = setInterval(() => {
      void claim.renew().catch(() => {
        // SILENT: the next fence reports lost ownership.
      });
    }, 30_000);
    try {
      for (const event of cursor.events) {
        await claim.fence(db);
        await deliverPurchaseDispatch(event, host);
      }
      // The class this Pass was claimed under, which the coordinator keeps
      // for the alarms it handles without a database.
      const workClass = (await runPassMemberRequested(
        db,
        runId,
        "purchase.dispatch",
      ))
        ? "immediate"
        : "routine";
      for (;;) {
        if (!(await claim.renew())) throw new ClaimLapsedError();
        const current = await readRun(db, runId);
        if (
          current?.status === "paused_auth" &&
          current.failureCode === "execution_limit"
        ) {
          const until = await pendingFundingResumeAt(db, runId);
          if (!until) {
            await (
              await import("~/server/ai/funding-wait")
            ).resumeFundingPausedRuns(db);
            return { cursor, done: false, availableAt: new Date() };
          }
          return {
            cursor: { runId: cursor.runId, events: [] },
            done: false,
            availableAt: until ?? new Date(Date.now() + 60_000),
            waitCause: "funding",
          };
        }
        const working = await coordinator.work(token, workClass);
        await Promise.all(pending.splice(0));
        if (!working) {
          const stopped = await readRun(db, runId);
          if (
            stopped?.status === "paused_auth" &&
            stopped.failureCode === "execution_limit"
          )
            return {
              cursor: { runId: cursor.runId, events: [] },
              done: false,
              availableAt:
                (await pendingFundingResumeAt(db, runId)) ?? new Date(),
              waitCause: "funding",
            };
          return { cursor: { runId: cursor.runId, events: [] }, done: true };
        }
        // An automatic dispatch checkpoints when its window closes; the
        // coordinator keeps its transcript and the next window resumes it.
        if (claim.windowClosed?.())
          return {
            cursor: { runId: cursor.runId, events: [] },
            done: false,
            availableAt: new Date(),
          };
        await new Promise((resolve) => setTimeout(resolve, 5_000));
      }
    } finally {
      clearInterval(heartbeat);
    }
  },
});
