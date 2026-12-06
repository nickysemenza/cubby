/** Run intent belongs to its requester link; shared Answers outlive a Run. */
import { askState, kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  askRejectedSql,
  settledWithoutAnswerSql,
} from "~/server/kernel/ask-rejection";

import { ASK, RUN_WAITER } from "./vocab";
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
      AND EXISTS (SELECT FROM "AskScope" s WHERE s."askId"=a.id AND s."runId"=${id} AND s."cancelledAt" IS NULL) RETURNING id
  ) SELECT count(*)::int AS n FROM asks`);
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
 * Make a Run actor wait on its Run's unsettled Asks: an Answer or a member's
 * decision on any of them wakes the Run actor. Each Ask is linked once and
 * stays locked through this commit, so its settlement either precedes the link,
 * and the page's next read sees it settled, or follows it and wakes the Run.
 * Read the Run's Asks after this returns.
 */
export async function awaitRunAsks(db: Database, runId: string): Promise<void> {
  await repositoryQueries(db).execute(sql`
    WITH unlinked AS (
      SELECT a.id FROM "Ask" a
      WHERE a.id IN (SELECT "askId" FROM "AskScope" WHERE "runId" = ${runId}::uuid)
        AND a.state IN (${ASK.queued}, ${ASK.sent}) AND a."cancelledAt" IS NULL
        AND NOT ${settledWithoutAnswerSql(sql`a`)}
        AND NOT EXISTS (SELECT 1 FROM "AskScope" s WHERE s."askId" = a.id
          AND s."scopeKind" = ${RUN_WAITER} AND s."scopeKey" = ${runId} AND s."cancelledAt" IS NULL)
      ORDER BY a.id FOR UPDATE OF a
    )
    INSERT INTO "AskScope" ("askId", "scopeKind", "scopeKey", "runId")
    SELECT id, ${RUN_WAITER}, ${runId}, ${runId}::uuid FROM unlinked
    ON CONFLICT ("askId", "scopeKind", "scopeKey") DO UPDATE SET "cancelledAt" = NULL`);
}
