import { RETAINED_MAIL_CLASSIFICATION_FEATURE } from "@cubby/schemas/mailbox-research";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { householdDaySql } from "~/server/db/helpers/query";
import { run } from "~/server/db/schema";
import type { startReclassifyRun } from "~/server/domains/purchase-import/repo/gmail/reclassify-state";
import { retainedMailClassificationPending } from "~/server/domains/purchase-import/repo/gmail/session-classification-read";
import { settledWithoutAnswerSql } from "~/server/kernel/ask-rejection";

const CACHED_ANSWERS_PER_DAY = 512;
const MODEL_REQUESTS_PER_DAY = 32;
export const retainedClassificationKeyPrefix = "retained-mail-classification:";

type Target = Parameters<typeof startReclassifyRun>[3][number] & {
  actorUserId: string;
  cached: boolean;
};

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
    WHERE s."askId"=a.id AND (previous.input->>'retained'='true'
      OR previous."failureCode" IN (${"user_cancelled"}, ${"dispatch_aborted"})))`;
  const { rows } = await getDb(db).execute<Target>(sql`
    WITH candidates AS MATERIALIZED (
      SELECT "Email".id, "Email".shortcode, "Email"."ledgerPartyId", "Email"."mailboxId", "Email"."messageId",
        "Email".checksum, owner."userId" AS "actorUserId"
      FROM "Email" JOIN "LedgerParty" owner ON owner.id="Email"."ledgerPartyId"
      WHERE ${retainedMailClassificationPending()} AND owner."userId" IS NOT NULL
        AND "Email".checksum ~ '^[a-f0-9]{64}$'
    ), questions AS MATERIALIZED (
      SELECT a.id, a."inputHash", a."sentAt", a."cancelledAt", a."lastError",
        a.input #>> '{input,owner,ledgerPartyId}' AS party, a.input #>> '{input,owner,mailboxId}' AS mailbox,
        a.input #>> '{input,message,messageId}' AS message, a.input #>> '{input,message,checksum}' AS checksum
      FROM "Ask" a WHERE a.feature=${RETAINED_MAIL_CLASSIFICATION_FEATURE}
        AND a."promptVersion"=${promptVersion}
    ), ready AS MATERIALIZED (
      SELECT DISTINCT ON (c.id) c.*, ans."inputHash" IS NOT NULL AS cached
      FROM candidates c LEFT JOIN questions a ON a.party=c."ledgerPartyId"::text AND a.mailbox=c."mailboxId"
        AND a.message=c."messageId" AND a.checksum=c.checksum
      LEFT JOIN "Answer" ans ON ans."inputHash"=a."inputHash"
      WHERE a.id IS NULL OR (a."cancelledAt" IS NULL AND (
        ans."inputHash" IS NOT NULL OR (
          a."sentAt" IS NULL AND ${settledWithoutAnswerSql(sql`a`)} AND NOT ${alreadyHandled})))
      ORDER BY c.id, (ans."inputHash" IS NOT NULL) DESC, a.id
    )
    SELECT * FROM (SELECT * FROM ready WHERE cached ORDER BY shortcode LIMIT ${CACHED_ANSWERS_PER_DAY}) cached
    UNION ALL
    SELECT * FROM (SELECT * FROM ready WHERE NOT cached ORDER BY shortcode LIMIT ${MODEL_REQUESTS_PER_DAY}) payable
    ORDER BY cached DESC, shortcode
  `);
  return rows;
}
