import { gapWorkClass, kernelGapKind } from "@cubby/schemas/kernel/stage";
import { photoGroupProposalState } from "@cubby/schemas/photo-import-run";
import {
  runPurpose,
  runStatus,
  EXECUTED_RUN_PURPOSES,
  isStepRunPurpose,
} from "@cubby/schemas/run-fields";
import { workExecutor } from "@cubby/schemas/work-queue";
import { and, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam, householdDaySql } from "~/server/db/helpers/query";
import { related, outer } from "~/server/db/helpers/related";
import { run, run as runTable } from "~/server/db/schema";
import {
  cohortHasMemberChoice,
  currentCohortWaits,
} from "~/server/domains/run/repo/cohort-input";
import { openRunImportReviews } from "~/server/domains/run/repo/import-review-read";
import {
  attentionStatePredicate,
  settledAiRunPredicate,
  memberStoppedRunPredicate,
  retiredRunPredicate,
  historicalRoutineRunPredicate,
  queuedMailDiscoveryPredicate,
} from "~/server/domains/run/repo/work-attention";
import { workRunReviewRead } from "~/server/domains/run/repo/work-owners";
import { recordScope } from "~/server/generic/work-queue/repo/work-declarations";
import {
  selectWorkCandidates,
  type WorkSource,
} from "~/server/generic/work-queue/repo/work-source";

const execution: WorkSource = {
  id: "execution:run",
  family: "execution",
  executor: "dynamic",
  executors: ["automatic", "external", "human"],
  entity: "run",
  link: { kind: "record" },
  reasons: [
    {
      key: "execution:run",
      label: "Authorized execution or prerequisite wait",
    },
  ],
  candidates: async (db, scope) => ({
    query: selectWorkCandidates(db, execution, {
      entity: "run",
      id: sql`"Run".shortcode`,
      name: sql`"Run".purpose || ' · ' || "Run".status`,
      owners: workRunReviewRead().owners,
      exclusiveOwner: sql`"Run"."ledgerPartyId"`,
      date: householdDaySql(sql`"Run"."startedAt"`),
      // A Run stopped at its execution limit waits for a member to resume it.
      executor: sql`CASE WHEN ("Run".status = ${runStatus.enum.running} OR ${queuedMailDiscoveryPredicate({ id: outer(run.id), purpose: outer(run.purpose), status: outer(run.status), failureCode: outer(run.failureCode), progress: outer(run.progress), includeParked: false })}) THEN ${workExecutor.enum.automatic} WHEN "Run".status = ${runStatus.enum.needs_review} THEN ${workExecutor.enum.human} ELSE ${workExecutor.enum.external} END`,
      reason: execution.reasons[0]!.label,
      reasonKeys: [execution.id],
    })
      .from(workRunReviewRead().table)
      .where(
        and(
          sql`${notDeleted(alias(run, "Run"))} AND NOT ${retiredRunPredicate(sql`"Run"."retiredAt"`)} AND (("Run".status = ${runStatus.enum.running} AND ("Run".purpose = ANY(${textArrayParam(EXECUTED_RUN_PURPOSES.filter((purpose) => !isStepRunPurpose(purpose)))} ) OR "Run"."dispatchEventId" IS NOT NULL)) OR ${queuedMailDiscoveryPredicate({ id: outer(run.id), purpose: outer(run.purpose), status: outer(run.status), failureCode: outer(run.failureCode), progress: outer(run.progress), includeParked: false })} OR ("Run".status = ${runStatus.enum.needs_review} AND "Run"."failureCode" IN ('execution_limit') AND NOT ${related(
            runTable,
            (successor) =>
              sql`${successor.predecessorRunId} = ${outer(runTable.id)} AND ${successor.predecessorRunId} IS NOT NULL`,
            // The work moved even to a deleted successor.
            { includeDeleted: true },
          ).exists()}))`,
          recordScope(scope, sql`"Run".shortcode`),
        ),
      ),
  }),
};
const pendingPhotoProposals = sql`("Run".purpose = ${runPurpose.enum.photo_inventory} AND EXISTS (
  SELECT 1 FROM "PhotoGroupProposal" proposal WHERE proposal."runId" = "Run".id AND proposal.state = ${photoGroupProposalState.enum.proposed}
))`;
const account: WorkSource = {
  id: "account:run",
  family: "account",
  executor: "dynamic",
  executors: ["automatic", "external", "human"],
  entity: "run",
  link: { kind: "record" },
  reasons: [{ key: "account:run", label: "Run needs attention" }],
  candidates: async (db, scope) => ({
    query: selectWorkCandidates(db, account, {
      entity: "run",
      id: sql`"Run".shortcode`,
      name: sql`"Run".purpose || ' · ' || "Run".status`,
      owners: workRunReviewRead().owners,
      exclusiveOwner: sql`"Run"."ledgerPartyId"`,
      date: householdDaySql(sql`"Run"."startedAt"`),
      // Photo groups wait on the member's approval; a pause on its cause; a
      // failure is Background Work's. Review requires a separately offered action.
      executor: sql`CASE
        WHEN ${pendingPhotoProposals} THEN ${workExecutor.enum.human}
        WHEN "Run".status IN (${runStatus.enum.paused}, ${runStatus.enum.paused_auth}, ${runStatus.enum.paused_offline}) THEN ${workExecutor.enum.external}
        WHEN "Run".status IN (${runStatus.enum.failed}, ${runStatus.enum.dispatch_failed}) THEN ${workExecutor.enum.automatic}
        ELSE ${workExecutor.enum.automatic} END`,
      reason: account.reasons[0]!.label,
      reasonKeys: [account.id],
    })
      .from(workRunReviewRead().table)
      .where(
        and(
          sql`${notDeleted(alias(run, "Run"))} AND NOT ${memberStoppedRunPredicate(sql`"Run"."failureCode"`)} AND (
        (NOT ${retiredRunPredicate(sql`"Run"."retiredAt"`)} AND NOT ${historicalRoutineRunPredicate({ id: outer(run.id), purpose: outer(run.purpose), status: outer(run.status), trigger: outer(run.trigger), endedAt: outer(run.endedAt), failureCode: outer(run.failureCode) })} AND NOT ${settledAiRunPredicate({ id: outer(run.id), purpose: outer(run.purpose), status: outer(run.status), failureCode: outer(run.failureCode) })} AND NOT ${queuedMailDiscoveryPredicate({ id: outer(run.id), purpose: outer(run.purpose), status: outer(run.status), failureCode: outer(run.failureCode), progress: outer(run.progress) })} AND ${attentionStatePredicate(sql`"Run".status`)} AND "Run".status <> ${runStatus.enum.needs_review}
          AND NOT ${openRunImportReviews(sql`"Run".id`)})
        OR ${pendingPhotoProposals}
      )`,
          recordScope(scope, sql`"Run".shortcode`),
        ),
      ),
  }),
};
const sourceId = "cohort:evidence-wait";

const cohortWorkWaitSource: WorkSource = {
  id: sourceId,
  entity: null,
  family: "reconciliation",
  executor: "external",
  preserveReason: true,
  causeIdentity: { reconciler: "cohort", gapKind: kernelGapKind.enum.evidence },
  link: { kind: "record" },
  reasons: [{ key: sourceId, label: "Evidence for a record worked by Cubby" }],
  candidates: async (db, scope) => ({
    query: selectWorkCandidates(db, cohortWorkWaitSource, {
      entity: sql`waiting.kind`,
      id: sql`waiting.shortcode`,
      name: sql`waiting.shortcode`,
      key: sql`concat(${sourceId}::text, ':', waiting.shortcode, ':', waiting.cause)`,
      owners: sql`ARRAY[waiting.owner]`,
      shared: sql`coalesce(waiting.shared, false)`,
      exclusiveOwner: sql`waiting.owner`,
      reason: sql`waiting.reason`,
      reasonKeys: [sourceId],
      cause: sql`jsonb_build_object(
        'reconciler', 'cohort', 'gapKind', ${kernelGapKind.enum.evidence}::text,
        'workClass', ${gapWorkClass.enum.evidence_wait}::text, 'holdKind', null,
        'since', to_char(waiting.ended, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )`,
    })
      .from(sql`(
      SELECT DISTINCT ON (shortcode, cause) *
      FROM (${currentCohortWaits(scope.record ? sql`${scope.record.id}` : undefined, { evidenceOnly: true })}) candidates
      ORDER BY shortcode, cause, ended DESC
    ) waiting`)
      .where(
        sql`CASE WHEN NOT waiting.attempted AND NOT waiting.unreported
          AND (waiting.shared OR waiting.owner = ${scope.memberPartyId ?? null}::uuid)
          THEN NOT ${cohortHasMemberChoice(sql`waiting.id`, sql`waiting.kind || ':' || waiting.id`)}
          ELSE false END`,
      ),
  }),
};

export const runWorkSources = [cohortWorkWaitSource, execution, account];
