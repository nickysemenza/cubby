/**
 * Run execution predicates over RunDO-hosted Runs (`Run.commitSeq IS NOT NULL`)
 * and prepared-import Work scopes.
 */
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
import {
  memberRunIdSql,
  PASS_MEMBER_KEY,
} from "~/server/domains/run/repo/run-timing";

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

/** Executed Run kinds hosted by RunDurableObject. */
export type PassRunPurpose = ExecutedRunPurpose;

/** includes-deleted: origin keeps its member-request admission class after deletion or retirement. */
export const runPassMemberRequestedSql = (
  runId: SQL,
): SQL<boolean> => sql<boolean>`EXISTS (
  SELECT 1 FROM "Run" rm
  WHERE rm.id = (${runId})::uuid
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

/** SQL true while `runId` still owes background execution. */
export const runPassOwed = (runId: SQL): SQL<boolean> => sql<boolean>`EXISTS (
  SELECT 1 FROM "Run" r WHERE r.id = (${runId})::uuid
    AND (
      r.status IN (${runStatus.enum.running}, ${runStatus.enum.paused})
      OR (r.status = ${runStatus.enum.paused_auth} AND r."failureCode" = ${"execution_limit"})
    )
    AND ${notDeleted("r")}
    AND r."retiredAt" IS NULL)`;

/** SQL true while `runId` is actively running. */
export const runPassWorking = (
  runId: SQL,
  population = false,
  _at?: SQL,
): SQL<boolean> =>
  population
    ? sql<boolean>`(${runId})::uuid IN (
        SELECT r.id FROM "Run" r
        WHERE r.status = ${runStatus.enum.running}
          AND ${notDeleted("r")}
          AND r."retiredAt" IS NULL
      )`
    : sql<boolean>`EXISTS (
        SELECT 1 FROM "Run" r
        WHERE r.id = (${runId})::uuid
          AND r.status = ${runStatus.enum.running}
          AND ${notDeleted("r")}
          AND r."retiredAt" IS NULL
      )`;

/** A mail admission owner must still owe this exact Run generation. */
export const runHasLivePass = (input: {
  id: SQL;
  purpose: SQL;
  generation: SQL;
  requireAttempt?: boolean;
}): SQL<boolean> => sql<boolean>`EXISTS (
  SELECT 1 FROM "Run" r WHERE r.id = (${input.id})::uuid
    AND r.purpose = ${input.purpose}
    AND r.status IN (${runStatus.enum.running}, ${runStatus.enum.paused})
    AND ${notDeleted("r")}
    AND r."retiredAt" IS NULL
    AND coalesce((r.progress->>'attempt')::int, 0) >= 1
    AND (r.progress->>'attempt') = (${input.generation})::text
    ${input.requireAttempt ? sql`AND coalesce((r.progress->>'attempt')::int, 0) >= 1` : sql``})`;

/** The frozen future funding deadline of a Run's work, or all work when unscoped. */
export const fundingWaitUntilSql = (runId?: SQL): SQL => sql`(
  (SELECT min(((r.progress->>'fundingWaitUntil')::timestamptz AT TIME ZONE 'UTC'))
    FROM "Run" r WHERE r.status = ${runStatus.enum.paused_auth}
    AND r."failureCode" = ${"execution_limit"}
    AND ${notDeleted("r")}
    AND r."retiredAt" IS NULL
    AND (r.progress->>'fundingReleasedAt') IS NULL
    AND (r.progress->>'fundingWaitUntil') IS NOT NULL
    AND (r.progress->>'fundingWaitUntil')::timestamptz > now()
    ${runId ? sql`AND r.id = ${runId}` : sql``})
)`;
