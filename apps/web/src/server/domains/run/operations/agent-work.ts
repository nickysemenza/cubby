import { buildActorContext } from "@cubby/schemas/context";
import { entitySchema } from "@cubby/schemas/entity";
import type { LedgerPartyId, UserId } from "@cubby/schemas/identifiers";
import type { RecordGapsPage } from "@cubby/schemas/kernel/work";
import { runStatus } from "@cubby/schemas/run-fields";
import { sha256Hex } from "@cubby/shared/sha256";
import { and, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";

import { quietHoursEnd } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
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
import { preparedImportWaitingSql } from "~/server/domains/run/repo/run-execution";
import { readRecordGaps } from "~/server/domains/work/service/record-gaps";
import { workRead } from "~/server/generic/work-queue/repo/work-read";
import { householdWrite } from "~/server/kernel/api";
import { WorkDeferredError } from "~/server/kernel/work-errors";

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
const waitingImport = preparedImportWaitingSql({
  id: sql`"Run".id`,
  purpose: sql`"Run".purpose`,
  status: sql`"Run".status`,
});
function retrySelection(): never {
  const retry = new Date(Date.now() + 30 * 60_000);
  throw new WorkDeferredError(
    "Agent work selection needs a complete work read",
    quietHoursEnd(retry) ?? retry,
    "provider_capacity",
  );
}
async function lastCohort(db: Database, scope: ReadScope) {
  const [last] = await getDb(db)
    .select({
      id: run.id,
      status: run.status,
      evidenceChanged: sql<boolean>`exists(select 1 from "RunOperation" a join "AuditLog" change on change."entityId"=(a.result->>'entityId')::uuid where a."runId"=${run.id} and a.kind='member_session_assignment' and change."createdAt" > ${run.endedAt})`,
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
async function selectCohort(db: Database, scope: ReadScope) {
  let incomplete = false;
  const page = (cause?: string, cursor?: string) =>
    withWorkStatementLimit(6, () =>
      workRead<RecordGapsPage>(
        db,
        (database) =>
          readRecordGaps(database, scope.id, {
            workClass: "agent_work",
            order: "valuable",
            limit: 100,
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
        !cause,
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
          cause: cause.key,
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
  const prepared = await getDb(db)
    .select({ id: run.shortcode, updated: run.updatedAt })
    .from(run)
    .where(
      and(
        eq(run.actorUserId, scope.userId),
        eq(run.ledgerPartyId, scope.id),
        isNull(run.deletedAt),
        isNull(run.retiredAt),
        waitingImport,
      ),
    )
    .orderBy(run.startedAt, run.id);
  if (prepared.length)
    groups.push({
      cause: "Prepared file import",
      count: prepared.length,
      page: async () => ({
        records: prepared.map((row) => ({
          id: row.id,
          basis: row.updated.toISOString(),
        })),
        nextCursor: null,
      }),
    });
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
    if (best && best.count >= group.count) break;
    const available = new Map<string, string | null>();
    let after: string | null = null;
    do {
      const batch = await group.page(after ?? undefined);
      if (batch.partial) {
        incomplete = true;
        available.clear();
        break;
      }
      for (const row of batch.records)
        if (!held.has(row.id)) available.set(row.id, row.basis);
      after = batch.nextCursor;
      if (!held.size && available.size >= 20) break;
    } while (after);
    if (!available.size) continue;
    const cohort = [...available].slice(0, 20);
    const [change] = await getDb(db)
      .select({ id: auditLog.id })
      .from(entityIdentity)
      .innerJoin(auditLog, eq(auditLog.entityId, entityIdentity.id))
      .where(
        inArray(
          entityIdentity.shortcode,
          cohort.map(([code]) => code),
        ),
      )
      .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
      .limit(1);
    const basis = await sha256Hex(
      JSON.stringify([group.cause, cohort, change?.id]),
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
/** The purchase census offers one cohort. Its ordinary Pass owns timeout and contention retries. */
export async function admitAgentWork(db: Database) {
  if (quietHoursEnd() || (await readAutomaticAiStop(db))) return;
  const members = await getDb(db)
    .select({ id: ledgerParty.id, userId: ledgerParty.userId })
    .from(ledgerParty)
    .where(and(eq(ledgerParty.kind, "member"), isNull(ledgerParty.deletedAt)))
    .orderBy(ledgerParty.id);
  for (const member of members) {
    if (
      !member.userId ||
      !(await findActivePurchaseAgentGrant(db, member.userId))
    )
      continue;
    const scope = { id: member.id, userId: member.userId };
    const previous = await lastCohort(db, scope);
    if (
      previous &&
      ["running", "paused", "paused_auth"].includes(previous.status)
    )
      continue;
    if (previous && !previous.progress && !previous.evidenceChanged) continue;
    const selectedAt = new Date();
    const { best: next, incomplete } = await selectCohort(db, scope);
    if (!next) {
      if (incomplete) retrySelection();
      continue;
    }
    const actor = buildActorContext(scope.userId, "system");
    await householdWrite(db, async (tx) => {
      const current = await lastCohort(tx, scope);
      if (
        current?.id !== previous?.id ||
        quietHoursEnd() ||
        (await readAutomaticAiStop(tx, true)) ||
        !(await findActivePurchaseAgentGrant(tx, scope.userId))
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
    });
    if (incomplete) retrySelection();
    return;
  }
}
