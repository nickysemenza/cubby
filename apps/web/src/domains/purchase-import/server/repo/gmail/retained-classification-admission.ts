import {
  priorityScore,
  workOutcomeKey,
  type WorkPriority,
} from "@cubby/schemas/work-priority";
import { sql, type SQL } from "drizzle-orm";
import { groupBy } from "es-toolkit";

import { failedQuoteProofSql } from "~/domains/email/server/repo/email-sql";
import type { startReclassifyRun } from "~/domains/purchase-import/server/repo/gmail/reclassify-state";
import {
  retainedMailClassificationAwaitingAnswer,
  retainedMailClassificationPending,
} from "~/domains/purchase-import/server/repo/gmail/session-classification-read";
import { readMailImportSettings } from "~/domains/purchase-import/server/repo/mail-import-settings";
import {
  boostedWorkRecordIdsSql,
  readWorkPriorities,
} from "~/domains/work/server/repo/work-priority";
import { newestAnswerHashSql } from "~/server/ai/repo/model-answer";
import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb } from "~/server/db/helpers/core";
import { householdDaySql } from "~/server/db/helpers/query";
import { email, run } from "~/server/db/schema";

const MODEL_REQUESTS_PER_DAY = 256;
export const MAIL_SORT_NEXT_ITEM_RULE = `Newest eligible saved mail from enabled mailboxes sets each member’s turns. Moved-up emails get that member’s first turns and snoozed emails wait (up to ${MODEL_REQUESTS_PER_DAY} classifier requests/day).`;
export const retainedClassificationKeyPrefix = "retained-mail-classification:";

type Target = Parameters<typeof startReclassifyRun>[3][number] & {
  actorUserId: string;
  shortcode: (typeof email.$inferSelect)["shortcode"];
  receivedAt: Date | string | null;
  proofRetry: boolean | null;
};

type PriorityTarget = Pick<Target, "id" | "ledgerPartyId" | "shortcode">;

const relevanceOutcome = ({ shortcode }: PriorityTarget) => ({
  id: shortcode,
  check: "email_relevance_undecided",
});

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
  original: PriorityTarget & Pick<typeof email.$inferSelect, "checksum">,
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
  // A snooze blocks a new request. A saved Answer can still be published.
  if (
    question?.mayRequest &&
    (await readSnoozedRetainedClassificationIds(db, [original])).has(
      original.id,
    )
  )
    return { ...question, mayRequest: false };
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

const retainedClassificationCandidates = (
  enabledMailboxes: readonly string[],
  filter = sql`TRUE`,
) => sql`
    SELECT "Email".id, "Email".shortcode, "Email"."ledgerPartyId", "Email"."mailboxId", "Email"."messageId",
      "Email".checksum, "Email"."runId", "Email"."receivedAt", owner."userId" AS "actorUserId",
      ("Email".classification=${"uncertain"} AND ${failedQuoteProofSql(sql`"Email"."classificationReason"`)}) AS "proofRetry"
    FROM "Email" JOIN "LedgerParty" owner ON owner.id="Email"."ledgerPartyId"
    WHERE ${retainedMailClassificationPending()} AND owner."userId" IS NOT NULL
      AND "Email"."mailboxId" = ANY(${textArrayParam(enabledMailboxes)})
      AND "Email".checksum ~ '^[a-f0-9]{64}$'
      AND ${retainedMailClassificationAwaitingAnswer()}
      AND ("Email"."runId" IS NULL OR NOT ${stoppedClassification(sql`"Email"."runId"`)})
      AND ${filter}
    ORDER BY "Email"."receivedAt" DESC NULLS LAST, "Email".shortcode DESC
  `;

const priorityFor = (
  priorities: ReadonlyMap<string, WorkPriority>,
  row: PriorityTarget,
) => priorities.get(workOutcomeKey(relevanceOutcome(row)));

export async function readSnoozedRetainedClassificationIds(
  db: Database,
  targets: readonly PriorityTarget[],
  now = new Date(),
) {
  const snoozed = new Set<PriorityTarget["id"]>();
  for (const group of Object.values(
    groupBy(targets, (row) => row.ledgerPartyId),
  )) {
    const [first] = group;
    if (!first) continue;
    const priorities = await readWorkPriorities(
      db,
      first.ledgerPartyId,
      group.map(relevanceOutcome),
      { now },
    );
    for (const row of group) {
      if (priorityFor(priorities, row)?.mode === "snooze") snoozed.add(row.id);
    }
  }
  return snoozed;
}

/** This is a read-only forecast as well as the roster frozen by admission.
 * Moving a saved email up can use its owner's turn, never another member's. */
export async function selectRetainedClassificationTargets(db: Database) {
  const { enabledMailboxes } = await readMailImportSettings(db);
  const eligible: Target[] = [];
  if (!enabledMailboxes.length) return eligible;
  const now = new Date();
  for (
    let offset = 0;
    eligible.length < MODEL_REQUESTS_PER_DAY;
    offset += MODEL_REQUESTS_PER_DAY
  ) {
    const { rows } = await getDb(db).execute<Target>(sql`
      ${retainedClassificationCandidates(enabledMailboxes)}
      LIMIT ${MODEL_REQUESTS_PER_DAY} OFFSET ${offset}
    `);
    const snoozed = await readSnoozedRetainedClassificationIds(db, rows, now);
    eligible.push(...rows.filter(({ id }) => !snoozed.has(id)));
    if (rows.length < MODEL_REQUESTS_PER_DAY) break;
  }
  const turns = eligible.slice(0, MODEL_REQUESTS_PER_DAY);
  const rankedByMember = new Map<string, Target[]>();
  for (const memberTurns of Object.values(
    groupBy(turns, (row) => row.ledgerPartyId),
  )) {
    const [first] = memberTurns;
    if (!first) continue;
    const memberId = first.ledgerPartyId;
    // Read explicit boosts beyond the ordinary candidate window. The same
    // eligibility, mailbox ownership and abandoned-source fences apply.
    const { rows: movedUp } = await getDb(db).execute<Target>(
      retainedClassificationCandidates(
        enabledMailboxes,
        sql`
        "Email"."ledgerPartyId"=${memberId}
        AND "Email".shortcode IN (${boostedWorkRecordIdsSql(memberId)})
      `,
      ),
    );
    const priorities = await readWorkPriorities(
      db,
      memberId,
      movedUp.map(relevanceOutcome),
      { now },
    );
    const boosted = movedUp
      .flatMap((row) => {
        if (priorityFor(priorities, row)?.mode !== "boost") return [];
        const age =
          row.receivedAt === null
            ? null
            : (now.getTime() - new Date(row.receivedAt).getTime()) / 86_400_000;
        return [
          {
            row,
            score: priorityScore({
              urgent: false,
              waitingDays: age ?? 0,
              ageDays: age,
              amount: null,
              fixableWeight: 1,
              boosted: true,
            }),
          },
        ];
      })
      .sort((a, b) => b.score - a.score)
      .map(({ row }) => row);
    const boosts = new Set(boosted.map(({ id }) => id));
    rankedByMember.set(
      memberId,
      [
        ...boosted,
        ...memberTurns.filter(({ id }) => !boosts.has(id)),
      ].reverse(),
    );
  }
  return turns.map(({ ledgerPartyId }) =>
    rankedByMember.get(ledgerPartyId)!.pop()!,
  );
}
