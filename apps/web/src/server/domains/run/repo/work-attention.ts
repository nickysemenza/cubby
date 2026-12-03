import { imageProcessingJobState } from "@cubby/schemas/image-processing";
import {
  HISTORICAL_MAIL_IMPORT_OFF,
  MAIL_DISCOVERY_ADMISSION_WAIT,
} from "@cubby/schemas/mailbox-research";
import { photoGroupProposalState } from "@cubby/schemas/photo-import-run";
import {
  RUN_KINDS,
  runPurpose,
  runStatus,
  runTrigger,
  type RunKindDeclaration,
} from "@cubby/schemas/run-fields";
import { eq, notInArray, sql, type SQL } from "drizzle-orm";

import { textArrayParam } from "~/server/db/helpers/query";
import { related } from "~/server/db/helpers/related";
import { imageProcessingJob } from "~/server/db/retained-tables";
import { openRunImportReviews } from "~/server/domains/run/repo/import-review-read";
import {
  runPassOwed,
  runHasLivePass,
} from "~/server/domains/run/repo/run-execution";

const RUN = runStatus.enum;

/** A retained execution obligation: an owned live Job or the Run's owed Pass. */
const runHasLiveWork = (runId: SQL): SQL<boolean> => runPassOwed(runId);

export const parkedMailDiscoveryPredicate = (input: {
  purpose: SQL;
  status: SQL;
  failureCode: SQL;
}) =>
  sql<boolean>`(${input.purpose} = ${runPurpose.enum.mail_discovery}
    AND ${input.status} = ${RUN.paused}
    AND ${input.failureCode} IS NOT DISTINCT FROM ${HISTORICAL_MAIL_IMPORT_OFF})`;

/** A queued discovery is automatic demand only while its canonical generation remains live. */
export function queuedMailDiscoveryPredicate(input: {
  id: SQL;
  purpose: SQL;
  status: SQL;
  failureCode: SQL;
  progress: SQL;
  includeParked?: boolean;
}): SQL<boolean> {
  return sql<boolean>`CASE WHEN ${input.includeParked !== false} AND ${parkedMailDiscoveryPredicate(input)} THEN true
    WHEN ${input.purpose} = ${runPurpose.enum.mail_discovery}
    AND ${input.status} = ${RUN.paused} AND ${input.failureCode} = ${MAIL_DISCOVERY_ADMISSION_WAIT}
    THEN ${runHasLivePass({ id: input.id, purpose: input.purpose, generation: sql`${input.progress}->>'attempt'` })}
    ELSE false END`;
}
const historicalRoutineStepPurposes = Object.entries(RUN_KINDS).flatMap(
  ([purpose, declaration]) => {
    const kind: RunKindDeclaration = declaration;
    return kind.historical && kind.routine && kind.steps && !kind.execution
      ? [purpose]
      : [];
  },
);

const unresolvedImageWorkExists = (id: SQL) =>
  related(imageProcessingJob, (item) => eq(item.runId, id))
    .where((item) =>
      notInArray(item.state, [
        imageProcessingJobState.enum.ready,
        imageProcessingJobState.enum.skipped,
      ]),
    )
    .exists();

/** Run states the work queue treats as needing a person. */
export const attentionStatePredicate = (state: SQL): SQL =>
  sql`${state} IN (${RUN.paused}, ${RUN.paused_auth}, ${RUN.paused_offline}, ${RUN.needs_review}, ${RUN.failed}, ${RUN.dispatch_failed})`;

/** Permanent coordinator retirement closes execution recovery, not source review. */
export const retiredRunPredicate = (retiredAt: SQL): SQL<boolean> =>
  sql<boolean>`${retiredAt} IS NOT NULL`;

/** Explicit member stops remain in history without requesting recovery. */
export const memberStoppedRunPredicate = (failureCode: SQL): SQL<boolean> =>
  sql<boolean>`(${failureCode} IS NOT DISTINCT FROM ${"user_cancelled"} OR ${failureCode} IS NOT DISTINCT FROM ${"dispatch_aborted"})`;

/** A historical scheduled executor is history only when no retained obligation remains. */
export function historicalRoutineRunPredicate(input: {
  id: SQL;
  purpose: SQL;
  status: SQL;
  trigger: SQL;
  endedAt: SQL;
  failureCode: SQL;
}): SQL<boolean> {
  if (!historicalRoutineStepPurposes.length) return sql<boolean>`false`;
  // CASE keeps obligation probes off unrelated Run kinds on every Work poll.
  // Keep the Ask probe correlated so these few Runs use their indexed roster.
  return sql<boolean>`CASE WHEN ${input.purpose} = ANY(${textArrayParam(historicalRoutineStepPurposes)})
    AND ${input.trigger} = ${runTrigger.enum.scheduled} AND ${input.endedAt} IS NOT NULL
    AND ${input.status} IN (${RUN.failed}, ${RUN.dispatch_failed}, ${RUN.needs_review})
    AND ${input.failureCode} IS DISTINCT FROM 'execution_limit'
  THEN NOT ${runHasLiveWork(input.id)}
    AND NOT EXISTS (SELECT 1 FROM "AskScope" s WHERE s."runId" = ${input.id} OFFSET 0)
    AND NOT ${unresolvedImageWorkExists(input.id)}
    AND NOT ${openRunImportReviews(input.id)}
    AND NOT EXISTS (SELECT 1 FROM "PhotoGroupProposal" historical_proposal WHERE historical_proposal."runId" = ${input.id} AND historical_proposal.state = ${photoGroupProposalState.enum.proposed})
  ELSE false END`;
}

/** Settled AI history closes recovery only; it never rewrites the failed Run. */
export function settledAiRunPredicate(input: {
  id: SQL;
  purpose: SQL;
  status: SQL;
  failureCode: SQL;
}): SQL<boolean> {
  // Keep Ask roster checks correlated by Run so the planner can probe the
  // scope index on broad queue reads.
  return sql<boolean>`(${input.purpose} = ${runPurpose.enum.ai_refresh}
    AND ${input.status} = ${RUN.failed}
    AND ${input.failureCode} IS NOT DISTINCT FROM ${"ai_work_failed"}
    AND EXISTS (SELECT 1 FROM "AskScope" s WHERE s."runId" = ${input.id} OFFSET 0)
    AND NOT EXISTS (SELECT 1 FROM "AskScope" s JOIN "Ask" a ON a.id = s."askId"
      WHERE s."runId" = ${input.id} AND s."cancelledAt" IS NULL AND a.state <> ${"answered"} OFFSET 0)
    AND NOT ${runHasLiveWork(input.id)}
    AND NOT ${unresolvedImageWorkExists(input.id)})`;
}
