/** Run intent belongs to its requester link; shared Answers outlive a Run. */
import { askState, kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  askRejectedSql,
  settledWithoutAnswerSql,
} from "~/server/kernel/ask-rejection";
import {
  PASS_ANSWER_WAKE_FLOOR_MS,
  runOwnedPassRoutineSql,
} from "~/server/kernel/pass-timing";
import { firstStartAtSql } from "~/server/kernel/quiet-hours";
import { isoText, fromIso } from "~/server/kernel/sql-time";

import { askEligibleAt } from "./claim";
import { ASK, PASS_WAITER } from "./vocab";
import { wakeAfterCommit } from "./wake";

/** A member may promote quiet-hour work or re-admit exhausted slices, scoped by live demand. */
export async function admitRunSlices(
  db: Database,
  runId: string,
  action: "wake_now" | "retry_failed_slice",
) {
  const retry = action === "retry_failed_slice";
  const eligible = retry
    ? sql`(attempts >= "maxAttempts" OR ("lastError" IS NOT NULL AND "waitCause" IS NULL AND "availableAt">now()))`
    : sql`attempts < "maxAttempts" AND isfinite("availableAt") AND ("availableAt" <= now() OR "waitCause" = ${kernelWaitCause.enum.quiet_hours})`;
  const id = sql`${runId}::uuid`;
  const result = await repositoryQueries(db).execute<{
    n: number;
  }>(sql`WITH asks AS (
    UPDATE "Ask" a SET "admittedAt"=now(),"availableAt"=now(),"waitCause"=NULL,"wakeVersion"="wakeVersion"+1,
      "claimToken"=NULL,"claimDeadline"=NULL,"updatedAt"=now()
      ${retry ? sql`,attempts=0,"sentAt"=NULL,"lastError"=NULL` : sql``}
    WHERE state=${askState.enum.queued} AND (${retry} OR NOT hosted) AND "cancelledAt" IS NULL AND ("claimToken" IS NULL OR "claimDeadline"<=now())
      AND NOT ${askRejectedSql(sql`a`)} AND ${eligible}
      AND EXISTS (SELECT FROM "AskScope" s WHERE s."askId"=a.id AND s."runId"=${id} AND s."cancelledAt" IS NULL) RETURNING id,hosted
  ), passes AS (
    UPDATE "Pass" SET "admittedAt"=now(), "availableAt"=now(), "waitCause"=NULL,"wakeVersion"="wakeVersion"+1,
      "claimToken"=NULL,"claimDeadline"=NULL,"updatedAt"=now()
      ${retry ? sql`,attempts=0,"transientFailures"=0,"lastError"=NULL` : sql``}
    WHERE "runId"=${id} AND "doneAt" IS NULL AND "cancelledAt" IS NULL
      AND ("claimToken" IS NULL OR "claimDeadline"<=now()) AND (${eligible} OR (${retry} AND "waitCause"=${kernelWaitCause.enum.in_flight} AND EXISTS (SELECT FROM asks a JOIN "AskScope" s ON s."askId"=a.id WHERE a.hosted AND s."cancelledAt" IS NULL AND s."scopeKind"=${PASS_WAITER} AND s."scopeKey"="Pass".name || ':' || "Pass".key))) RETURNING 1
  ) SELECT ((SELECT count(*) FROM passes)+(SELECT count(*) FROM asks))::int AS n`);
  if (retry && !result.rows[0]?.n)
    throw new Error("This Run has no failed or exhausted slice to retry");
  await wakeAfterCommit(db);
}

export async function cancelRunAsks(db: Database, runId: string) {
  // Run cancellation owns its own timestamp, even if the Ask retired the link.
  const result = await repositoryQueries(db).execute<{ askId: string }>(sql`
    UPDATE "AskScope" s SET "cancelledAt" = clock_timestamp()
    FROM "Ask" a WHERE a.id = s."askId" AND s."runId" = ${runId}::uuid
      AND (s."cancelledAt" IS NULL OR s."cancelledAt" = a."cancelledAt")
    RETURNING s."askId"`);
  return result.rows.length;
}

/**
 * Explicit Run retry revives its demand and exhausted unsent calls, never
 * unknown calls or calls the provider rejected for their content. Revived Asks are due now while the Run's Pass may keep a
 * later funding deadline, so the relaunch transaction asks for a commit wake
 * here. A caller that revives ahead of the relaunch asks for none: a consumer
 * woken before the Run is running would execute its Asks without their Run.
 */
export async function retryRunAsks(
  db: Database,
  runId: string,
  options: { wake: boolean },
) {
  const q = repositoryQueries(db);
  await q.execute(sql`
    UPDATE "AskScope" s SET "cancelledAt" = NULL
    FROM "Ask" a WHERE a.id = s."askId" AND s."runId" = ${runId}::uuid
      AND s."cancelledAt" IS NOT NULL AND a."cancelledAt" IS NULL`);
  await q.execute(sql`
    UPDATE "Ask" a SET attempts = 0, "availableAt" = now(), "lastError" = NULL
    WHERE a.state = ${askState.enum.queued} AND a.attempts >= a."maxAttempts"
      AND NOT ${askRejectedSql(sql`a`)}
      AND EXISTS (SELECT 1 FROM "AskScope" s WHERE s."askId" = a.id AND s."runId" = ${runId}::uuid)`);
  if (options.wake) await wakeAfterCommit(db);
}

/**
 * Make a Pass wait on its Run's unsettled Asks: an Answer or a member's
 * decision on any of them brings the Pass forward. Each Ask is linked once
 * and stays locked through this commit, so its settlement either precedes the
 * link, and the page's next read sees it settled, or follows it and wakes the
 * Pass. Read the Run's Asks after this returns.
 */
export async function awaitRunAsks(
  db: Database,
  runId: string,
  pass: { name: string; key: string },
): Promise<void> {
  const scopeKey = `${pass.name}:${pass.key}`;
  await repositoryQueries(db).execute(sql`
    WITH unlinked AS (
      SELECT a.id FROM "Ask" a
      WHERE a.id IN (SELECT "askId" FROM "AskScope" WHERE "runId" = ${runId}::uuid)
        AND a.state IN (${ASK.queued}, ${ASK.sent}) AND a."cancelledAt" IS NULL
        AND NOT ${settledWithoutAnswerSql(sql`a`)}
        AND NOT EXISTS (SELECT 1 FROM "AskScope" s WHERE s."askId" = a.id
          AND s."scopeKind" = ${PASS_WAITER} AND s."scopeKey" = ${scopeKey} AND s."cancelledAt" IS NULL)
      ORDER BY a.id FOR UPDATE OF a
    )
    INSERT INTO "AskScope" ("askId", "scopeKind", "scopeKey", "runId")
    SELECT id, ${PASS_WAITER}, ${scopeKey}, ${runId}::uuid FROM unlinked
    ON CONFLICT ("askId", "scopeKind", "scopeKey") DO UPDATE SET "cancelledAt" = NULL`);
}

/** A dependency's settlement wakes the page. Its recovery timer follows the
 * earliest movable Ask, backing off when a ready population hasn't shrunk. */
export async function runAnswerRecovery(
  db: Database,
  pass: { name: string; key: string },
  seconds: number,
  previous?: { pending: number; seconds: number },
) {
  const { rows } = await repositoryQueries(db).execute<{
    pending: number;
    seconds: number;
    at: string | null;
  }>(sql`
    WITH pending AS (
      SELECT count(*)::int AS n, min(${askEligibleAt(sql`a`)}) AS earliest
      FROM "Ask" a WHERE a.state IN (${ASK.queued}, ${ASK.sent}) AND a."cancelledAt" IS NULL
        AND a.attempts < a."maxAttempts" AND NOT ${settledWithoutAnswerSql(sql`a`)} AND EXISTS (SELECT 1 FROM "AskScope" s
          WHERE s."askId" = a.id AND s."runId" = ${pass.key}::uuid AND s."cancelledAt" IS NULL)
    ), paced AS (
      SELECT *, CASE WHEN n = ${previous?.pending ?? -1} THEN greatest(${seconds}::int, least(21600, ${previous?.seconds ?? 0}::int * 2))
        ELSE ${seconds}::int END AS seconds FROM pending
    ), deadline AS (
      SELECT *, CASE WHEN n = 0 THEN now()::timestamp + make_interval(secs => least(seconds, ${PASS_ANSWER_WAKE_FLOOR_MS / 1000})) WHEN earliest <= now() THEN
        now()::timestamp + make_interval(secs => seconds) ELSE nullif(earliest, 'infinity'::timestamp) END AS at FROM paced
    ) SELECT n AS pending, seconds, ${isoText(firstStartAtSql(sql`d.at`, runOwnedPassRoutineSql(sql`p`)))} AS at
      FROM deadline d, "Pass" p WHERE p.name = ${pass.name} AND p.key = ${pass.key}`);
  const row = rows[0]!;
  return {
    availableAt: fromIso(row.at),
    answerWait: { pending: row.pending, seconds: row.seconds },
  };
}
