import type { ActorContext } from "@cubby/schemas/context";
import { runStatus, type RunPurpose } from "@cubby/schemas/run-fields";
import { sql } from "drizzle-orm";

import { workflowRunControlledBy } from "~/domains/run/server/repo/control-scope";
import { runPurposePolicy } from "~/domains/run/server/repo/purpose-policy-rules";
import { readBackgroundWork } from "~/domains/work/server/repo/background-work-read";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
  hostedRunStepPurposeSchema,
} from "~/server/worker/background-jobs";

/**
 * Promote just the observed Run held for quiet hours. Provider gates clear on
 * their own backoff, so only Run items offer Run now.
 */
export async function runBackgroundWorkNow(
  db: Database,
  actor: ActorContext,
  itemId: string,
) {
  const refused = { started: false };
  const page = await readBackgroundWork(db, actor, { itemId, limit: 2 });
  const [item] = page.items;
  if (
    page.items.length !== 1 ||
    !item?.canRunNow ||
    item.id !== itemId ||
    item.kind !== "run" ||
    !item.run
  ) {
    return refused;
  }

  const { rows } = await repositoryQueries(db).execute<{
    id: string;
    purpose: RunPurpose;
    ownedByViewer: boolean;
  }>(sql`
    SELECT r.id::text AS id, r.purpose::text AS purpose,
      ${workflowRunControlledBy(sql`r."actorUserId"`, sql`party."userId"`, actor.userId)} AS "ownedByViewer"
    FROM "Run" r
    LEFT JOIN "LedgerParty" party ON party.id = r."ledgerPartyId" AND ${notDeleted("party")}
    WHERE r.shortcode = ${item.run.id}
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
  const started = await enqueueBackgroundJob({
    version: BACKGROUND_JOB_MESSAGE_VERSION,
    kind: "run_step",
    runId: target.id,
    purpose: purpose.data,
    reason: "member_run_now",
  });
  return { started };
}
