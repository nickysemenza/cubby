import { buildActorContext } from "@cubby/schemas/context";
import { entitySchema } from "@cubby/schemas/entity";
import type { LedgerPartyId, UserId } from "@cubby/schemas/identifiers";
import { runStatus } from "@cubby/schemas/run-fields";
import { workQueueInput, type WorkQueueInput } from "@cubby/schemas/work-queue";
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
import { findActivePurchaseAgentGrant } from "~/server/domains/run/repo/agent-auth";
import { readAutomaticAiStop } from "~/server/domains/run/repo/automatic-ai-stop";
import { startMemberSession } from "~/server/domains/run/repo/member-session";
import { preparedImportWaitingSql } from "~/server/domains/run/repo/run-execution";
import { readWorkQueue } from "~/server/domains/work/service/work-queue-read";
import { workRead } from "~/server/generic/work-queue/repo/work-read";
import { householdWrite, needsYou } from "~/server/kernel/api";
import { WorkDeferredError } from "~/server/kernel/work-errors";

type ReadScope = { id: LedgerPartyId; userId: UserId };
type Group = {
  cause: string;
  count: number;
  records: (offset: number) => Promise<{ id: string; basis: string | null }[]>;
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
function partialRead(meta: {
  incompleteSources?: readonly unknown[];
  incompleteDiagnosticSources?: readonly unknown[];
  incompleteProjectIds?: readonly unknown[];
}) {
  return Boolean(
    meta.incompleteSources?.length ||
    meta.incompleteProjectIds?.length ||
    meta.incompleteDiagnosticSources?.length,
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
  const queue = async (input: WorkQueueInput) => {
    const page = await workRead(
      db,
      (database) =>
        readWorkQueue(database, {
          input: workQueueInput.parse(input),
          memberOnly: true,
          memberPartyId: scope.id,
        }),
      retrySelection,
    );
    incomplete ||= partialRead(page.meta);
    return page;
  };
  const summary = await queue({ view: "agent", pageSize: 0 });
  const gaps = await workRead(
    db,
    (database) =>
      needsYou(database, {
        actor: "agent",
        memberPartyId: scope.id,
        summary: true,
      }),
    retrySelection,
  );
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
  const groups: Group[] = (summary.meta.summary?.cells ?? []).flatMap((cell) =>
    cell.entity
      ? [
          {
            cause: JSON.stringify([cell.entity, cell.reason]),
            count: cell.count,
            records: async (offset: number) =>
              (
                await queue({
                  view: "agent",
                  reason: [cell.reason],
                  entity: cell.entity ? [cell.entity] : [],
                  pageSize: 100,
                  pageIndex: offset / 100,
                })
              ).items.flatMap((row) =>
                row.id
                  ? [{ id: row.id, basis: row.cause?.since ?? row.reason }]
                  : [],
              ),
          },
        ]
      : [],
  );
  for (const group of gaps.groups ?? [])
    groups.push({
      cause: group.key,
      count: group.count,
      records: async (offset) =>
        (
          await workRead(
            db,
            (database) =>
              needsYou(database, {
                actor: "agent",
                memberPartyId: scope.id,
                cluster: group.key,
                limit: 100,
                offset,
              }),
            retrySelection,
          )
        ).items.map((item) => ({ id: item.shortcode, basis: item.since })),
    });
  if (prepared.length)
    groups.push({
      cause: "Prepared file import",
      count: prepared.length,
      records: async (offset) =>
        prepared
          .slice(offset, offset + 100)
          .map((row) => ({ id: row.id, basis: row.updated.toISOString() })),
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
    for (let offset = 0; offset < group.count; offset += 100) {
      const rows = await group.records(offset);
      for (const row of rows)
        if (!held.has(row.id)) available.set(row.id, row.basis);
      if (!held.size && available.size >= 20) break;
    }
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
    const count = held.size ? available.size : group.count;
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
