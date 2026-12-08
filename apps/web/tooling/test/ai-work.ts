import {
  advanceStepRun,
  type StepPlan,
} from "~/server/domains/run/service/step-run";
import { withTestRunExecution } from "~/server/testing/background-queue";
import type { RunId } from "@cubby/schemas/identifiers";
import { eq, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { run, runStep } from "~/server/db/schema";
import { getDb } from "~/server/db/helpers/core";
import { advanceReclassificationRun } from "~/server/domains/purchase-import/service/gmail/reclassification-run";
import type { ReclassificationPorts } from "~/server/domains/purchase-import/service/gmail/reclassification-target";
import { reclassifyEmails } from "~/server/domains/purchase-import/service/gmail/reclassify";
import { loadMailReclassificationRead } from "~/server/domains/purchase-import/repo/gmail/reclassification-read";
import { emailReclassifyResults } from "@cubby/schemas/email-actions";
import type { z } from "zod";

export async function reclassifyForTest(
  ...args: Parameters<typeof reclassifyEmails>
) {
  const [db, input, actor, ports] = args;
  const submitted = await reclassifyEmails(db, input, actor, {
    ...ports,
  });
  const results: z.infer<typeof emailReclassifyResults> = [];
  for (const code of submitted.runIds) {
    const [owner] = await getDb(db)
      .select()
      .from(run)
      .where(eq(run.shortcode, code));
    if (!owner?.ledgerPartyId)
      throw new Error("Synthetic reclassification owner is missing");
    await driveAiWork(db, owner.id, ports);
    const read = await loadMailReclassificationRead(db, code, {
      userId: actor.userId,
      ledgerPartyId: owner.ledgerPartyId,
    });
    results.push(...(read?.receipts?.results ?? []));
  }
  results.sort(
    (left, right) => input.ids.indexOf(left.id) - input.ids.indexOf(right.id),
  );
  return { ...submitted, results };
}

/** Drive hosted Run pages in-process under a fenced RunDO execution lease. */
export async function driveAiWork(
  db: Database,
  id: RunId,
  ports?: ReclassificationPorts,
  plan?: StepPlan,
  afterPage?: () => Promise<void>,
) {
  for (let cycle = 0; cycle < 205; cycle++) {
    const [owner] = await getDb(db).select().from(run).where(eq(run.id, id));
    if (!owner) throw new Error("Synthetic Run is missing");
    if (
      owner.status === "completed" ||
      owner.status === "failed" ||
      owner.status === "needs_review" ||
      owner.status === "dispatch_failed"
    ) {
      return;
    }
    const rawAttempt =
      typeof owner.progress === "object" &&
      owner.progress !== null &&
      "attempt" in owner.progress
        ? owner.progress.attempt
        : undefined;
    const attempt =
      typeof rawAttempt === "number" && Number.isFinite(rawAttempt)
        ? rawAttempt
        : 1;
    const done = await withTestRunExecution(
      db,
      id,
      async () => {
        const params = { runId: id, attempt };
        if (owner.purpose === "sweep") {
          await getDb(db)
            .update(runStep)
            .set({ meta: sql`${runStep.meta} - 'capacityUntil'` })
            .where(eq(runStep.runId, id));
          const result = await advanceStepRun(db, params, plan);
          return result.kind === "finished" || result.kind === "lost";
        }
        return !(await advanceReclassificationRun(db, params, ports));
      },
      { generation: attempt },
    );
    await afterPage?.();
    if (done) return;
  }
  throw new Error("Synthetic AI work did not settle within its bounded pages");
}
