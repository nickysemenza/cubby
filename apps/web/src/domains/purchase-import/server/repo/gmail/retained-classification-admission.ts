import { sql, type SQL } from "drizzle-orm";

import type { startReclassifyRun } from "~/domains/purchase-import/server/repo/gmail/reclassify-state";
import {
  retainedMailClassificationAwaitingAnswer,
  retainedMailClassificationPending,
} from "~/domains/purchase-import/server/repo/gmail/session-classification-read";
import { newestAnswerHashSql } from "~/server/ai/repo/model-answer";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { householdDaySql } from "~/server/db/helpers/query";
import { email, run } from "~/server/db/schema";

const MODEL_REQUESTS_PER_DAY = 256;
export const MAIL_SORT_NEXT_ITEM_RULE = `Newest undecided saved mail first (up to ${MODEL_REQUESTS_PER_DAY} classifier requests/day).`;
export const retainedClassificationKeyPrefix = "retained-mail-classification:";

type Target = Parameters<typeof startReclassifyRun>[3][number] & {
  actorUserId: string;
};

/** A stop fences new classifier calls. */
// includes-deleted: disposing a Run cannot restore its cancelled work.
const stoppedClassification = (sourceRunId: SQL) => sql`EXISTS (
  SELECT 1
  FROM "Run" producer
  LEFT JOIN "Run" history ON history.id=producer."parentRunId"
  WHERE producer.id=${sourceRunId}
    AND (producer."failureCode" IN (${"user_cancelled"}, ${"run_cancelled"}, ${"dispatch_aborted"})
      OR (history.purpose=${"mail_discovery"} AND history.progress #>> '{discoveryScope,mode}'=${"broad"}
        AND history."failureCode" IN (${"user_cancelled"}, ${"run_cancelled"}, ${"dispatch_aborted"})))
)`;

export async function readRetainedClassificationQuestion(
  db: Database,
  original: Pick<typeof email.$inferSelect, "id" | "checksum">,
  inputHash: string,
) {
  const {
    rows: [question],
  } = await getDb(db).execute<{
    mayRequest: boolean;
    output: unknown;
  }>(sql`
    SELECT CASE WHEN b.output->>'disposition'=${"classified"} OR ${retainedMailClassificationAwaitingAnswer()}
      THEN b.output END AS output,
      (b."inputHash" IS NULL AND ${retainedMailClassificationAwaitingAnswer()}
      AND (${email.runId} IS NULL OR NOT ${stoppedClassification(sql`${email.runId}`)})) AS "mayRequest"
    FROM ${email}
    LEFT JOIN "Answer" b ON b."inputHash"=${newestAnswerHashSql(inputHash)}
    WHERE ${email.id}=${original.id} AND ${email.checksum}=${original.checksum}
      AND ${retainedMailClassificationPending()}
  `);
  return question;
}

export async function hasDailyRetainedClassificationRoster(
  db: Database,
  day: string,
) {
  // includes-deleted: deleting or cancelling a Run does not restore its budget.
  const [saved] = await getDb(db)
    .select({ id: run.id })
    .from(run)
    .where(sql`starts_with(${run.clientKey}, ${retainedClassificationKeyPrefix}) AND (
      starts_with(${run.clientKey}, ${`${retainedClassificationKeyPrefix}${day}:`}) OR
      ${householdDaySql(run.endedAt)} = ${day}::date OR
      (${run.status} IN (${"running"}, ${"paused_auth"}, ${"paused"}, ${"paused_offline"})
        AND ${run.deletedAt} IS NULL AND ${run.retiredAt} IS NULL))`)
    .limit(1);
  return Boolean(saved);
}

export const retainedClassificationRoster = () => sql`
    SELECT "Email".id, "Email".shortcode, "Email"."ledgerPartyId", "Email"."mailboxId", "Email"."messageId",
      "Email".checksum, "Email"."runId", "Email"."receivedAt", owner."userId" AS "actorUserId",
      "Email".classification, "Email"."classificationReason"
    FROM "Email" JOIN "LedgerParty" owner ON owner.id="Email"."ledgerPartyId"
    WHERE ${retainedMailClassificationPending()} AND owner."userId" IS NOT NULL
      AND "Email".checksum ~ '^[a-f0-9]{64}$'
      AND ${retainedMailClassificationAwaitingAnswer()}
      AND ("Email"."runId" IS NULL OR NOT ${stoppedClassification(sql`"Email"."runId"`)})
    ORDER BY "Email"."receivedAt" DESC NULLS LAST, "Email".shortcode DESC
    LIMIT ${MODEL_REQUESTS_PER_DAY}
  `;

export async function selectRetainedClassificationTargets(db: Database) {
  const { rows } = await getDb(db).execute<Target>(
    retainedClassificationRoster(),
  );
  return rows;
}
