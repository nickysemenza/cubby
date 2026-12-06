/**
 * Run execution predicates over RunDO-hosted Runs (`Run.commitSeq IS NOT NULL`)
 * and prepared-import Work scopes.
 */
import { PREPARED_IMPORT_SCOPE } from "@cubby/schemas/kernel/background-work";
import { askState, kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import { resolveStage, type KernelGap } from "@cubby/schemas/kernel/stage";
import { importOperationStatusOut } from "@cubby/schemas/purchase-import";
import {
  runPurpose,
  runStatus,
  type ExecutedRunPurpose,
} from "@cubby/schemas/run-fields";
import { sql, type SQL } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { memberRunIdSql, PASS_MEMBER_KEY } from "~/server/kernel/pass-timing";
import { isoText } from "~/server/kernel/sql-time";

export const PREPARED_IMPORT_WAIT =
  "Prepared, waiting for a member to approve and import";

export const preparedImportHasCommitSql = (
  runId: SQL,
  { allowFailed = false } = {},
) =>
  sql<boolean>`EXISTS (SELECT 1 FROM "RunOperation" o WHERE o."runId" = ${runId}
    AND o.kind = 'commit_purchase_import'
    ${allowFailed ? sql`AND o.state <> ${importOperationStatusOut.shape.state.enum.failed}` : sql``})`;

/** The durable prepare receipt stays available through an unstarted or refused commit. */
export const preparedImportWaitingSql = (owner: {
  id: SQL;
  purpose: SQL;
  status: SQL;
}) =>
  sql<boolean>`(${owner.status} = ${runStatus.enum.running} AND ${owner.purpose} = ${runPurpose.enum.file_import}
    AND EXISTS (SELECT 1 FROM "RunOperation" o WHERE o."runId" = ${owner.id}
      AND o.kind = 'prepare_purchase_import' AND o.state = ${importOperationStatusOut.shape.state.enum.completed})
    AND NOT ${preparedImportHasCommitSql(owner.id)})`;

const preparedImportReadyGap = {
  kind: "evidence",
  input: PREPARED_IMPORT_WAIT,
  actor: "source:member approval",
  workClass: "evidence_wait",
  holdKind: null,
  cause: "run.prepared-import-ready",
  roster: "stable",
  until: null,
  inputHash: null,
  actions: [],
} satisfies Omit<KernelGap, "since">;
const preparedImportHeldGap = {
  kind: "decision",
  input:
    "Review Product choices on the prepared import Run, then approve and import",
  actor: "you",
  workClass: "member_hold",
  holdKind: "identity_ambiguity",
  cause: "run.prepared-import-hold",
  roster: "stable",
  until: null,
  inputHash: null,
  actions: [],
} satisfies Omit<KernelGap, "since" | "cohort">;

const preparedImportStage = {
  ready: resolveStage({
    ended: false,
    working: false,
    stuck: false,
    gaps: [preparedImportReadyGap],
  }),
  held: resolveStage({
    ended: false,
    working: false,
    stuck: false,
    gaps: [preparedImportHeldGap],
  }),
};

/**
 * A prepare receipt is ready when it lists at least one order and every order
 * lists its lines, each with `requiresProductResolution` false. Anything
 * else, including a malformed receipt, holds the Run for the member.
 */
const preparationReadySql = (result: SQL) => sql<boolean>`CASE
  WHEN jsonb_typeof(${result}->'orders') = 'array' AND jsonb_array_length(${result}->'orders') > 0
  THEN NOT EXISTS (SELECT FROM jsonb_array_elements(${result}->'orders') ord(value)
    WHERE CASE WHEN jsonb_typeof(ord.value->'lines') = 'array'
      THEN EXISTS (SELECT FROM jsonb_array_elements(ord.value->'lines') line(value)
        WHERE jsonb_typeof(line.value->'requiresProductResolution') IS DISTINCT FROM ${"boolean"}
          OR line.value->'requiresProductResolution' = 'true'::jsonb)
      ELSE true END)
  ELSE false END`;

/**
 * Prepared-import Work, derived from each waiting Run's latest prepare
 * receipt: ready for the member's approval, or held for Product choices.
 * A commit operation, retirement or the Run ending removes it in the same read.
 */
export const preparedImportWorkSql = () => sql`
  SELECT r.id AS "runId", r."startedAt", receipt.at, receipt.ready
  FROM "Run" r
  CROSS JOIN LATERAL (
    SELECT o."completedAt" AS at, ${preparationReadySql(sql`o.result`)} AS ready
    FROM "RunOperation" o
    WHERE o."runId" = r.id AND o.kind = 'prepare_purchase_import'
      AND o.state = ${importOperationStatusOut.shape.state.enum.completed} AND o.result IS NOT NULL
    ORDER BY o."completedAt" DESC, o.id DESC LIMIT 1
  ) receipt
  WHERE ${notDeleted("r")} AND r."retiredAt" IS NULL
    AND ${preparedImportWaitingSql({ id: sql`r.id`, purpose: sql`r.purpose`, status: sql`r.status` })}`;

/**
 * Derived `preparedImport` scope rows for waiting prepared-import Runs.
 */
export const preparedImportScopeSql = () => sql`
  SELECT ${PREPARED_IMPORT_SCOPE}::text AS "scopeKind", w."runId"::text AS "scopeKey",
    CASE WHEN w.ready THEN ${preparedImportStage.ready} ELSE ${preparedImportStage.held} END AS stage,
    jsonb_build_array(CASE WHEN w.ready THEN ${JSON.stringify(preparedImportReadyGap)}::jsonb
      ELSE ${JSON.stringify(preparedImportHeldGap)}::jsonb || jsonb_build_object('cohort', w."runId"::text) END
      || jsonb_build_object('since', ${isoText(sql`w.at`)})) AS gaps,
    NULL::text AS "mergedIntoKey", ${"derived"}::text AS rules, NULL::timestamp AS "inputsChangedAt", w.at AS "reconciledAt"
  FROM (${preparedImportWorkSql()}) w`;

/**
 * `ScopeState` for Work readers: stored scopes plus each waiting prepared
 * import as a derived `preparedImport` scope with one gap since its receipt.
 */
export const workScopeStateSql = () => sql`(
  SELECT "scopeKind", "scopeKey", stage, gaps, "mergedIntoKey", rules, "inputsChangedAt", "reconciledAt"
  FROM "ScopeState" WHERE "scopeKind" <> ${PREPARED_IMPORT_SCOPE}
  UNION ALL
  ${preparedImportScopeSql()}
)`;

/** Executed Run kinds hosted by RunDurableObject. */
export type PassRunPurpose = ExecutedRunPurpose;

/** includes-deleted: origin keeps its member-request admission class after deletion or retirement. */
export const runPassMemberRequestedSql = (
  runId: SQL,
): SQL<boolean> => sql<boolean>`EXISTS (
  SELECT 1 FROM "Run" rm
  WHERE rm.id = (${runId})::uuid
    AND rm."commitSeq" IS NOT NULL
    AND (
      (rm.progress->>${PASS_MEMBER_KEY}) IS NOT NULL
      OR ${memberRunIdSql(sql`rm.id`)}
    )
)`;

/** Work the Run starts inherits a member request; a paid grant is never inherited. */
export async function runPassMemberRequested(
  db: RepositoryQueryInput,
  runId: string,
): Promise<boolean> {
  const result = await repositoryQueries(db).execute<{ member: boolean }>(
    sql`SELECT ${runPassMemberRequestedSql(sql`${runId}`)} AS member`,
  );
  return result.rows[0]?.member ?? false;
}

/** SQL true while `runId`'s RunDO host still owes execution. */
export const runPassOwed = (runId: SQL): SQL<boolean> => sql<boolean>`EXISTS (
  SELECT 1 FROM "Run" r WHERE r.id = (${runId})::uuid
    AND r."commitSeq" IS NOT NULL
    AND (
      r.status IN (${runStatus.enum.running}, ${runStatus.enum.paused})
      OR (r.status = ${runStatus.enum.paused_auth} AND r."failureCode" = ${"execution_limit"})
    )
    AND ${notDeleted("r")}
    AND r."retiredAt" IS NULL)`;

/** SQL true while `runId`'s RunDO host is actively running. */
export const runPassWorking = (
  runId: SQL,
  population = false,
  _at?: SQL,
): SQL<boolean> =>
  population
    ? sql<boolean>`(${runId})::uuid IN (
        SELECT r.id FROM "Run" r
        WHERE r."commitSeq" IS NOT NULL
          AND r.status = ${runStatus.enum.running}
          AND ${notDeleted("r")}
          AND r."retiredAt" IS NULL
      )`
    : sql<boolean>`EXISTS (
        SELECT 1 FROM "Run" r
        WHERE r.id = (${runId})::uuid
          AND r."commitSeq" IS NOT NULL
          AND r.status = ${runStatus.enum.running}
          AND ${notDeleted("r")}
          AND r."retiredAt" IS NULL
      )`;

/** A mail admission owner must still owe this exact Run generation on RunDO. */
export const runHasLivePass = (input: {
  id: SQL;
  purpose: SQL;
  generation: SQL;
  requireAttempt?: boolean;
}): SQL<boolean> => sql<boolean>`EXISTS (
  SELECT 1 FROM "Run" r WHERE r.id = (${input.id})::uuid
    AND r."commitSeq" IS NOT NULL
    AND r.purpose = ${input.purpose}
    AND r.status IN (${runStatus.enum.running}, ${runStatus.enum.paused})
    AND ${notDeleted("r")}
    AND r."retiredAt" IS NULL
    AND coalesce((r.progress->>'attempt')::int, 0) >= 1
    AND (r.progress->>'attempt') = (${input.generation})::text
    ${input.requireAttempt ? sql`AND (coalesce((r.progress->>'attempt')::int, 0) > 1 OR r."commitSeq" > 0)` : sql``})`;

/** The frozen future funding deadline of a Run's kernel or RunDO work, or all work when unscoped. */
export const fundingWaitUntilSql = (runId?: SQL): SQL => sql`least(
  (SELECT min(a."availableAt") FROM "Ask" a WHERE a.state = ${askState.enum.queued}
    AND a."waitCause" = ${kernelWaitCause.enum.funding} AND a."cancelledAt" IS NULL AND a."availableAt" > now()
    ${runId ? sql`AND EXISTS (SELECT 1 FROM "AskScope" s WHERE s."askId" = a.id AND s."runId" = ${runId})` : sql``}),
  (SELECT min(((r.progress->>'fundingWaitUntil')::timestamptz AT TIME ZONE 'UTC'))
    FROM "Run" r WHERE r."commitSeq" IS NOT NULL
    AND r.status = ${runStatus.enum.paused_auth}
    AND r."failureCode" = ${"execution_limit"}
    AND ${notDeleted("r")}
    AND r."retiredAt" IS NULL
    AND (r.progress->>'fundingReleasedAt') IS NULL
    AND (r.progress->>'fundingWaitUntil') IS NOT NULL
    AND (r.progress->>'fundingWaitUntil')::timestamptz > now()
    ${runId ? sql`AND r.id = ${runId}` : sql``})
)`;
