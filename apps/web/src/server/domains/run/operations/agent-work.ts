import { buildActorContext } from "@cubby/schemas/context";
import { entitySchema } from "@cubby/schemas/entity";
import type { LedgerPartyId, UserId } from "@cubby/schemas/identifiers";
import { PREPARED_IMPORT_SCOPE } from "@cubby/schemas/kernel/background-work";
import { decisionActorKind } from "@cubby/schemas/kernel/stage";
import type { RecordGapsPage } from "@cubby/schemas/kernel/work";
import { runStatus } from "@cubby/schemas/run-fields";
import { sha256Hex } from "@cubby/shared/sha256";
import { and, desc, eq, gt, inArray, isNull, sql, type SQL } from "drizzle-orm";

import {
  householdDateTime,
  householdLocalDate,
  quietHoursEnd,
} from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  auditLog,
  entityIdentity,
  ledgerParty,
  run,
  runOperation,
  runFinding,
} from "~/server/db/schema";
import { withWorkStatementLimit } from "~/server/db/work-read-budget";
import { findActivePurchaseAgentGrant } from "~/server/domains/run/repo/agent-auth";
import { readAutomaticAiStop } from "~/server/domains/run/repo/automatic-ai-stop";
import { startMemberSession } from "~/server/domains/run/repo/member-session";
import { readRecordGaps } from "~/server/domains/work/service/record-gaps";
import { workRead } from "~/server/generic/work-queue/repo/work-read";
import { householdWrite } from "~/server/kernel/api";

type ReadScope = { id: LedgerPartyId; userId: UserId };
type Group = {
  cause: string;
  count: number;
  page: (cursor?: string) => Promise<{
    records: { id: string; basis: string | null }[];
    nextCursor: string | null;
    partial?: boolean;
  }>;
};
/** Timestamp of a new input for a record. Projection and reconciliation audit rows cannot reopen it. */
function latestInput(id: SQL, subject: SQL, previous: SQL) {
  return sql`greatest(
    (select max(d.at) from "Decision" d where d."actorKind"=${decisionActorKind.enum.member} and ${subject} in (d.subject,d.other)),
    (select max(ans."createdAt") from "AskScope" s join "Answer" ans on ans."askId"=s."askId"
      where s."scopeKey" in (${id}::text,${subject}) and not exists (
        select 1 from "Run" producer
        where producer.id in (ans."runId",s."runId") and (producer.id=${previous} or producer."parentRunId"=${previous}))),
    (select max(o."completedAt") from "RunOperation" o
      where o."runId" = ${id}::uuid AND ${subject} = 'run:' || o."runId"
        AND o.kind = 'prepare_purchase_import' AND o.state = ${runStatus.enum.completed}),
    (select max(obs."createdAt") from "SourceOccurrence" o join "SourceTransactionRecord" obs on obs.id=o."currentObservationId"
      where ${notDeleted("o")} and ${notDeleted("obs")} and o."acceptedTransactionId"=${id}::uuid)
  )`;
}
const dailyStopReason = "Two consecutive cohorts settled no records today";

async function dailyStop(db: Database) {
  const recent = await getDb(db)
    .select({
      settled: sql<boolean>`exists (select 1 from "RunOperation" a
      where a."runId"=${run.id} and a.kind='member_session_assignment'
        and a.state=${runStatus.enum.completed})`,
    })
    .from(run)
    .where(
      and(
        eq(run.purpose, "agent_work"),
        sql`${run.endedAt} >= ${householdDateTime(householdLocalDate()).toISOString()}::timestamptz`,
        isNull(run.deletedAt),
      ),
    )
    .orderBy(desc(run.endedAt), desc(run.id))
    .limit(2);
  return recent.length === 2 && recent.every((row) => !row.settled);
}
async function lastCohort(db: Database, scope: ReadScope) {
  const [last] = await getDb(db)
    .select({
      id: run.id,
      status: run.status,
      memberControlled: sql<boolean>`${runOperation.result} ?| ARRAY['memberStopped','memberResumed']`,
      evidenceChanged: sql<boolean>`exists (
        select 1 from "RunOperation" a
        cross join lateral (select a.result->>'entityId' id,
          (a.result->>'entityKind') || ':' || (a.result->>'entityId') subject) target
        where a."runId"=${run.id} and a.kind='member_session_assignment' and (
          ${latestInput(sql`target.id`, sql`target.subject`, sql`${run.id}`)} > ${run.endedAt}
        ))`,
      progress: sql<boolean>`exists (select 1 from "RunOperation" a where a."runId" = ${run.id} and a.kind='member_session_assignment' and a.state=${runStatus.enum.completed}) or exists (select 1 from ${runFinding} f where f."runId"=${run.id} and f."entityKind"=${entitySchema.enum.ledgerParty} and f.kind='unresolved_targets')`,
    })
    .from(run)
    .innerJoin(
      runOperation,
      and(
        eq(runOperation.runId, run.id),
        eq(runOperation.operationId, "cohort"),
      ),
    )
    .where(
      and(
        eq(run.purpose, "agent_work"),
        eq(run.ledgerPartyId, scope.id),
        isNull(run.deletedAt),
      ),
    )
    .orderBy(desc(run.startedAt))
    .limit(1);
  return last;
}
async function memberStops(db: Database) {
  const result = await getDb(db).execute<{
    cause: string;
    records: string[];
  }>(sql`
    SELECT result->>'cause' AS cause, result->'memberStopped' AS records FROM "RunOperation"
    WHERE kind='agent_work_cohort' AND result ? 'memberStopped'`);
  return result.rows;
}
async function selectCohort(
  db: Database,
  scope: ReadScope,
  previousId?: string,
) {
  let incomplete = false;
  const page = (cause?: string, cursor?: string) =>
    withWorkStatementLimit(6, () =>
      workRead<RecordGapsPage>(
        db,
        (database) =>
          readRecordGaps(database, scope.id, {
            workClass: "agent_work",
            order: "valuable",
            limit: cause ? 20 : 100,
            cause,
            cursor,
          }),
        () => ({
          causes: [],
          items: [],
          coverage: {},
          nextCursor: null,
          partialReason: "time_budget",
        }),
        true,
      ),
    );
  const groups: Group[] = [];
  let cursor: string | null = null;
  do {
    const summary: RecordGapsPage = await page(undefined, cursor ?? undefined);
    incomplete ||= Boolean(summary.partialReason);
    for (const cause of summary.causes) {
      if (cause.count === null) {
        incomplete = true;
        continue;
      }
      if (cause.count > 0)
        groups.push({
          cause: cause.key.startsWith(`kernel-gap/${PREPARED_IMPORT_SCOPE}/`)
            ? "Prepared file import"
            : cause.key,
          count: cause.count,
          page: async (after) => {
            const result = await page(cause.key, after);
            return {
              records: result.items.map((row) => ({
                id: row.shortcode,
                basis: row.cause?.since ?? row.reason,
              })),
              nextCursor: result.nextCursor,
              partial: Boolean(result.partialReason),
            };
          },
        });
    }
    cursor = summary.nextCursor;
  } while (cursor);
  // Claims are household-wide. The scheduler sees no other member's Run details.
  const leases = await getDb(db)
    .select({ code: sql<string>`${runOperation.result}->>'record'` })
    .from(runOperation)
    .innerJoin(run, eq(run.id, runOperation.runId))
    .where(
      and(
        eq(run.status, "running"),
        isNull(run.retiredAt),
        isNull(run.deletedAt),
        eq(runOperation.kind, "member_session_assignment"),
        eq(runOperation.state, "started"),
        sql`${runOperation.updatedAt} > now() - interval '30 minutes'`,
      ),
    );
  const held = new Set(leases.map((row) => row.code));
  const stops = await memberStops(db);
  const stoppedCauses = new Set(stops.map((stop) => stop.cause));
  for (const stop of stops) for (const code of stop.records) held.add(code);
  const known = await getDb(db)
    .select({ basis: runOperation.inputFingerprint })
    .from(runOperation)
    .innerJoin(run, eq(run.id, runOperation.runId))
    .where(
      and(
        eq(run.ledgerPartyId, scope.id),
        eq(runOperation.kind, "agent_work_cohort"),
        sql`${runOperation.result} ? 'findingId'`,
      ),
    );
  const reported = new Set(known.map((row) => row.basis));
  let best: {
    count: number;
    records: string[];
    cause: string;
    basis: string;
  } | null = null;
  for (const group of groups.sort(
    (a, b) => b.count - a.count || a.cause.localeCompare(b.cause),
  )) {
    if (stoppedCauses.has(group.cause)) continue;
    if (best && best.count >= group.count) break;
    const available = new Map<string, string | null>();
    let after: string | null = null;
    do {
      const batch = await group.page(after ?? undefined);
      incomplete ||= Boolean(batch.partial);
      for (const row of batch.records)
        if (!held.has(row.id)) available.set(row.id, row.basis);
      after = batch.nextCursor;
      if (!held.size && available.size >= 20) break;
    } while (after);
    if (!available.size) continue;
    const cohort = [...available].slice(0, 20);
    const changes = await getDb(db)
      .select({
        code: entityIdentity.shortcode,
        inputAt: sql<
          string | null
        >`${latestInput(sql`${entityIdentity.id}`, sql`${entityIdentity.kind} || ':' || ${entityIdentity.id}::text`, sql`${previousId ?? null}::uuid`)}::text`,
      })
      .from(entityIdentity)
      .where(
        inArray(
          entityIdentity.shortcode,
          cohort.map(([code]) => code),
        ),
      )
      .orderBy(entityIdentity.shortcode);
    const basis = await sha256Hex(
      JSON.stringify([group.cause, cohort, changes]),
    );
    if (reported.has(basis)) continue;
    const count = after ? group.count : available.size;
    if (!best || count > best.count)
      best = {
        records: cohort.map(([id]) => id),
        cause: group.cause,
        basis,
        count,
      };
  }
  return { best, incomplete };
}
/** Return a daytime deadline only when admission still owes a read. */
export async function admitAgentWork(db: Database) {
  const morning = quietHoursEnd();
  if (morning) return { reason: "Quiet hours", at: morning };
  if (await readAutomaticAiStop(db))
    return { reason: "Automatic AI work was stopped", at: null };
  if (await dailyStop(db)) return { reason: dailyStopReason, at: null };
  const reasons = new Set<string>();
  let partial = false;
  const members = await getDb(db)
    .select({ id: ledgerParty.id, userId: ledgerParty.userId })
    .from(ledgerParty)
    .where(and(eq(ledgerParty.kind, "member"), isNull(ledgerParty.deletedAt)))
    .orderBy(ledgerParty.id);
  for (const member of members) {
    if (
      !member.userId ||
      !(await findActivePurchaseAgentGrant(db, member.userId))
    ) {
      reasons.add("No active Pi grant for this member");
      continue;
    }
    const scope = { id: member.id, userId: member.userId };
    const previous = await lastCohort(db, scope);
    if (
      previous &&
      ["running", "paused", "paused_auth"].includes(previous.status)
    ) {
      reasons.add("A cohort is already running or paused");
      continue;
    }
    if (
      previous &&
      !previous.memberControlled &&
      !previous.progress &&
      !previous.evidenceChanged
    ) {
      reasons.add("The previous cohort needs new source evidence");
      continue;
    }
    const selectedAt = new Date();
    const { best: next, incomplete } = await selectCohort(
      db,
      scope,
      previous?.id,
    );
    partial ||= incomplete;
    if (!next) {
      reasons.add(
        incomplete
          ? "Waiting for remaining cause counts or record pages"
          : "No eligible unleased cohort with new work",
      );
      continue;
    }
    const actor = buildActorContext(scope.userId, "system");
    const admitted = await householdWrite(db, async (tx) => {
      if (await dailyStop(tx)) return "daily_stop";
      const current = await lastCohort(tx, scope);
      if (
        current?.id !== previous?.id ||
        quietHoursEnd() ||
        (await readAutomaticAiStop(tx, true)) ||
        !(await findActivePurchaseAgentGrant(tx, scope.userId))
      )
        return;
      if (
        (await memberStops(tx)).some(
          (stop) =>
            stop.cause === next.cause ||
            stop.records.some((code) => next.records.includes(code)),
        )
      )
        return;
      const [changed] = await getDb(tx)
        .select({ id: auditLog.id })
        .from(auditLog)
        .innerJoin(entityIdentity, eq(entityIdentity.id, auditLog.entityId))
        .where(
          and(
            inArray(entityIdentity.shortcode, next.records),
            gt(auditLog.createdAt, selectedAt),
          ),
        )
        .limit(1);
      if (changed) return;
      const selected = new Set(next.records);
      await startMemberSession(
        tx,
        actor,
        next.records,
        async (_db, id) => selected.has(id),
        Date.now(),
        next,
      );
      return true;
    });
    if (admitted === "daily_stop") return { reason: dailyStopReason, at: null };
    if (admitted) return { reason: "Admitted a cohort", at: null };
    reasons.add("The selection or admission authority changed before leasing");
    partial = true;
  }
  const reason = [...reasons].join(". ") || "No eligible member";
  if (partial) {
    const retry = new Date(Date.now() + 30 * 60_000);
    return { reason, at: quietHoursEnd(retry) ?? retry };
  }
  return { reason, at: null };
}
