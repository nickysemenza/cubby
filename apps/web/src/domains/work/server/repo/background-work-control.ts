import type { ActorContext } from "@cubby/schemas/context";
import { runStatus, type RunPurpose } from "@cubby/schemas/run-fields";
import { and, eq, isNull, sql } from "drizzle-orm";

import { workflowRunControlledBy } from "~/domains/run/server/repo/control-scope";
import { runPurposePolicy } from "~/domains/run/server/repo/purpose-policy-rules";
import { PASS_MEMBER_KEY } from "~/domains/run/server/repo/run-timing";
import {
  readRunNowTarget,
  refreshBackgroundWorkSnapshot,
} from "~/domains/work/server/repo/background-work-read";
import type { Database } from "~/server/db/database";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryAfterCommit,
  repositoryQueries,
} from "~/server/db/repository-access.boundary";
import { run as runTable } from "~/server/db/schema";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
  hostedRunStepPurposeSchema,
} from "~/server/worker/background-jobs";

/**
 * Promote just the observed Run held for quiet hours. The promotion is saved on
 * the Run, which keeps its owner, so this step and every later page run
 * overnight as member work. Provider gates clear on their own backoff, so only
 * Run items offer Run now.
 */
export async function runBackgroundWorkNow(
  db: Database,
  actor: ActorContext,
  itemId: string,
) {
  const refused = { started: false };
  const observed = await readRunNowTarget(db, actor, itemId);
  if (!observed) return refused;

  const { rows } = await repositoryQueries(db).execute<{
    id: string;
    purpose: RunPurpose;
    ownedByViewer: boolean;
  }>(sql`
    SELECT r.id::text AS id, r.purpose::text AS purpose,
      ${workflowRunControlledBy(sql`r."actorUserId"`, sql`party."userId"`, actor.userId)} AS "ownedByViewer"
    FROM "Run" r
    LEFT JOIN "LedgerParty" party ON party.id = r."ledgerPartyId" AND ${notDeleted("party")}
    WHERE r.shortcode = ${observed.shortcode}
      AND r.status = ${runStatus.enum.running}
      AND r."retiredAt" IS NULL
      AND r."failureCode" IS NULL
      AND ${notDeleted("r")}
      AND ${workflowRunControlledBy(sql`r."actorUserId"`, sql`party."userId"`, actor)}
    LIMIT 1`);
  const target = rows[0];
  if (!target) return refused;
  const purpose = hostedRunStepPurposeSchema.safeParse(target.purpose);
  if (!purpose.success) return refused;
  if (
    !target.ownedByViewer &&
    runPurposePolicy(purpose.data).control !== "household"
  ) {
    return refused;
  }
  const [promoted] = await getDb(db)
    .update(runTable)
    .set({
      progress: sql`(coalesce(${runTable.progress}, '{}'::jsonb) - 'deferredUntil') || ${JSON.stringify(
        { [PASS_MEMBER_KEY]: new Date().toISOString() },
      )}::jsonb`,
    })
    .where(
      and(
        eq(runTable.shortcode, observed.shortcode),
        eq(runTable.status, runStatus.enum.running),
        eq(runTable.routine, true),
        isNull(runTable.retiredAt),
        isNull(runTable.failureCode),
        // Two members may press Run now at once; only the first promotes it.
        sql`${runTable.progress}->>${PASS_MEMBER_KEY} IS NULL`,
        // A step may have recorded a retry or eligibility wait since the read;
        // promoting would erase it, so any change to either refuses.
        sql`${runTable.progress}->>'deferredUntil' IS NOT DISTINCT FROM ${observed.deferredUntil}::text`,
        sql`${runTable.progress}->>'waitingUntil' IS NOT DISTINCT FROM ${observed.waitingUntil}::text`,
        notDeleted(runTable),
      ),
    )
    .returning({ id: runTable.id });
  if (!promoted) return refused;
  // With an operation key this runs inside the receipt's transaction. A step
  // delivered before that commits would read the Run as still routine and park
  // it again. There the send comes after this returns; if it is lost, orphan
  // recovery wakes the promoted Run.
  let started = true;
  await repositoryAfterCommit(db, async (committedDb) => {
    started = await enqueueBackgroundJob({
      version: BACKGROUND_JOB_MESSAGE_VERSION,
      kind: "run_step",
      runId: promoted.id,
      purpose: purpose.data,
      reason: "member_run_now",
    });
    // Postgres is awake after this promotion commit; refresh the retained copy
    // so the next quiet-hours read shows the promoted Run immediately.
    await refreshBackgroundWorkSnapshot(committedDb, actor).catch(
      () => undefined,
    );
  });
  return { started };
}
