import { RETAINED_MAIL_CLASSIFICATION_FEATURE } from "@cubby/schemas/mailbox-research";
import { sql, type SQL } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { householdDaySql } from "~/server/db/helpers/query";
import { email, run } from "~/server/db/schema";
import type { startReclassifyRun } from "~/server/domains/purchase-import/repo/gmail/reclassify-state";
import {
  retainedMailClassificationAwaitingAnswer,
  retainedMailClassificationPending,
} from "~/server/domains/purchase-import/repo/gmail/session-classification-read";
import { settledWithoutAnswerSql } from "~/server/kernel/ask-rejection";

const CACHED_ANSWERS_PER_DAY = 512;
const MODEL_REQUESTS_PER_DAY = 256;
export const retainedClassificationKeyPrefix = "retained-mail-classification:";

type Target = Parameters<typeof startReclassifyRun>[3][number] & {
  actorUserId: string;
  cached: boolean;
};

/** A stop fences new classifier calls, including before the original filed an Ask. */
// includes-deleted: disposing a Run cannot restore its cancelled work.
const stoppedClassification = (askId: SQL, sourceRunId: SQL) => sql`EXISTS (
  SELECT FROM (
    SELECT ${sourceRunId} AS id WHERE ${sourceRunId} IS NOT NULL
    UNION ALL
    SELECT s."runId" FROM "AskScope" s WHERE s."askId"=${askId}
  ) requester
  JOIN "Run" producer ON producer.id=requester.id
  LEFT JOIN "Run" history ON history.id=producer."parentRunId"
  WHERE producer."failureCode" IN (${"user_cancelled"}, ${"run_cancelled"}, ${"dispatch_aborted"})
    OR (history.purpose=${"mail_discovery"} AND history.progress #>> '{discoveryScope,mode}'=${"broad"}
      AND history."failureCode" IN (${"user_cancelled"}, ${"run_cancelled"}, ${"dispatch_aborted"}))
)`;

const terminalSent = (a: SQL) =>
  sql`${a}."cancelledAt" IS NULL AND ${a}."sentAt" IS NOT NULL AND ${settledWithoutAnswerSql(a)}`;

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
    sentWithoutAnswer: boolean;
  }>(sql`
    SELECT CASE WHEN b.output->>'disposition'=${"classified"} OR ${retainedMailClassificationAwaitingAnswer()}
      THEN b.output END AS output,
      (b."inputHash" IS NULL AND ${retainedMailClassificationAwaitingAnswer()} AND a."cancelledAt" IS NULL
      AND NOT ${stoppedClassification(sql`a.id`, sql`${email.runId}`)}) AS "mayRequest",
      (${retainedMailClassificationAwaitingAnswer()} AND ${terminalSent(sql`a`)}) AS "sentWithoutAnswer"
    FROM ${email}
    LEFT JOIN "Ask" a ON a."inputHash"=${inputHash}
    LEFT JOIN "Answer" b ON b."inputHash"=${inputHash}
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

export async function selectRetainedClassificationTargets(
  db: Database,
  promptVersion: string,
) {
  // includes-deleted: a disposed recovery or member stop still fences that Ask.
  const alreadyHandled = sql`EXISTS (
    SELECT FROM "AskScope" s JOIN "Run" previous ON previous.id=s."runId"
    WHERE s."askId"=a.id AND previous.input->>'retained'='true')`;
  const { rows } = await getDb(db).execute<Target>(sql`
    WITH candidates AS MATERIALIZED (
      SELECT "Email".id, "Email".shortcode, "Email"."ledgerPartyId", "Email"."mailboxId", "Email"."messageId",
        "Email".checksum, "Email"."runId", "Email"."receivedAt", owner."userId" AS "actorUserId",
        (${retainedMailClassificationAwaitingAnswer()}) AS awaiting
      FROM "Email" JOIN "LedgerParty" owner ON owner.id="Email"."ledgerPartyId"
      WHERE ${retainedMailClassificationPending()} AND owner."userId" IS NOT NULL
        AND "Email".checksum ~ '^[a-f0-9]{64}$'
    ), ready AS MATERIALIZED (
      SELECT DISTINCT ON (c.id) c.*, (ans."inputHash" IS NOT NULL OR (${terminalSent(sql`a`)})) AS cached,
        coalesce(ans.output->>'disposition'=${"classified"}, false) AS verdict,
        coalesce(ans.output->>'relevance'=${"related"}, false) AS related
      FROM candidates c
      LEFT JOIN LATERAL (
        SELECT a.id, a."inputHash", a."sentAt", a."cancelledAt", a."lastError"
        FROM "Ask" a
        WHERE a.feature=${RETAINED_MAIL_CLASSIFICATION_FEATURE}
          AND a."promptVersion"=${promptVersion}
          AND a.input #>> '{input,owner,ledgerPartyId}' = c."ledgerPartyId"::text
          AND a.input #>> '{input,owner,mailboxId}' = c."mailboxId"
          AND a.input #>> '{input,message,messageId}' = c."messageId"
          AND a.input #>> '{input,message,checksum}' = c.checksum
      ) a ON true
      LEFT JOIN "Answer" ans ON ans."inputHash"=a."inputHash"
      WHERE ans.output->>'disposition'=${"classified"}
        OR (c.awaiting AND (
          ans."inputHash" IS NOT NULL OR (${terminalSent(sql`a`)})
          OR (a."cancelledAt" IS NULL AND NOT ${stoppedClassification(sql`a.id`, sql`c."runId"`)}
            AND (a.id IS NULL OR (
              a."sentAt" IS NULL AND ${settledWithoutAnswerSql(sql`a`)} AND NOT ${alreadyHandled})))))
      ORDER BY c.id, (ans."inputHash" IS NOT NULL) DESC, a.id
    )
    SELECT * FROM (SELECT * FROM ready WHERE cached ORDER BY verdict DESC, related DESC, "receivedAt" DESC NULLS LAST, shortcode DESC LIMIT ${CACHED_ANSWERS_PER_DAY}) cached
    UNION ALL
    SELECT * FROM (SELECT * FROM ready WHERE NOT cached ORDER BY "receivedAt" DESC NULLS LAST, shortcode DESC LIMIT ${MODEL_REQUESTS_PER_DAY}) payable
    ORDER BY cached DESC, verdict DESC, related DESC, "receivedAt" DESC NULLS LAST, shortcode DESC
  `);
  return rows;
}
