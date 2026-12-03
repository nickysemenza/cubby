import { buildActorContext } from "@cubby/schemas/context";
import type { LedgerPartyId, RunId, UserId } from "@cubby/schemas/identifiers";
import { PREPARED_IMPORT_SCOPE } from "@cubby/schemas/kernel/background-work";
import type { NeedsYouPage } from "@cubby/schemas/kernel/work";
import { preparePurchaseImportOut } from "@cubby/schemas/purchase-import";
import { sha256Hex } from "@cubby/shared/sha256";
import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  notExists,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";

import { quietHoursEnd } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  auditLog,
  entityIdentity,
  ledgerParty,
  run,
  runOperation,
} from "~/server/db/schema";
import { withWorkStatementLimit } from "~/server/db/work-read-budget";
import { readCohortClassifiableMail } from "~/server/domains/purchase-import/repo/gmail/session-classification-read";
import { retainedOrderReviewAvailable } from "~/server/domains/purchase-import/repo/work-sources";
import { findActivePurchaseAgentGrant } from "~/server/domains/run/repo/agent-auth";
import { cohortCanDecide } from "~/server/domains/run/repo/agent-capabilities";
import { readAutomaticAiStop } from "~/server/domains/run/repo/automatic-ai-stop";
import {
  cohortInputAt,
  currentCohortWaits,
} from "~/server/domains/run/repo/cohort-input";
import { importReviewGap } from "~/server/domains/run/repo/import-review-read";
import { PI_COHORT_RECORD_LIMIT } from "~/server/domains/run/repo/member-session";
import {
  startMemberSession,
  completeMemberSessionAssignment,
  cohortOutcomeAssignments,
} from "~/server/domains/run/repo/member-session";
import { liveRecordAssignment } from "~/server/domains/run/repo/member-session-lease";
import { preparedImportReady } from "~/server/domains/run/repo/prepared-import-work";
import { readRecordGaps } from "~/server/domains/work/service/record-gaps";
import { AppError } from "~/server/errors/app-error";
import { workRead } from "~/server/generic/work-queue/repo/work-read";
import { householdWrite, needsYou } from "~/server/kernel/api";
import { workAdmissionQuietHoursEnd } from "~/server/kernel/quiet-hours";

type ReadScope = { id: LedgerPartyId; userId: UserId };
type GapsPage = Awaited<ReturnType<typeof readRecordGaps>>;
type GapRow = GapsPage["items"][number];
type Offer = {
  record: string;
  entity: GapRow["entity"];
  gap: string;
  shared: boolean;
  action:
    | "machinery.decide"
    | "run.commit_prepared"
    | "purchase_import.prepare_reconciliation"
    | "purchase_import.classify_mail";
  reviewIds?: string[];
  mail?: { mailboxId: string; messageId: string };
  sourceChecksum?: string;
  workClass?: "agent_work";
  fields?: string[];
  input?: {
    runId: string;
    prepareOperationId: string;
    resolutions: never[];
    operationId: string;
  };
  basis?: Pick<NeedsYouPage["items"][number], "since" | "actions"> & {
    input: string;
  };
};
const causePriority = (group: { source: string; workCause: string }) => {
  if (group.workCause.startsWith(`kernel-gap/${PREPARED_IMPORT_SCOPE}/`))
    return 0;
  if (group.source === "order-source-review") return 1;
  if (/\/(purchaseEvent|bankEvent)\//.test(group.workCause)) return 2;
  if (group.source === "email:email") return 4;
  return 5;
};

async function cohortOffers(
  db: Database,
  scope: ReadScope,
  rows: GapRow[],
  source: string,
): Promise<Offer[]> {
  if (!rows.length) return [];
  if (source === "email:email") {
    const eligible = await readCohortClassifiableMail(
      db,
      scope.id,
      rows.map((row) => row.shortcode),
    );
    return rows.flatMap((row) => {
      const mail = eligible.find((value) => value.record === row.shortcode);
      return mail
        ? [
            {
              record: row.shortcode,
              entity: row.entity,
              gap: row.reason,
              shared: false,
              action: "purchase_import.classify_mail" as const,
              mail: { mailboxId: mail.mailboxId, messageId: mail.messageId },
              ...(mail.checksum && { sourceChecksum: mail.checksum }),
            },
          ]
        : [];
    });
  }
  if (source === "order-source-review") {
    const reviews = await getDb(db)
      .select({
        record: entityIdentity.shortcode,
        id: importReviewGap.id,
      })
      .from(importReviewGap)
      .innerJoin(
        entityIdentity,
        and(
          eq(entityIdentity.id, importReviewGap.entityId),
          eq(entityIdentity.kind, "purchase"),
          notDeleted(entityIdentity),
        ),
      )
      .where(
        and(
          eq(importReviewGap.ledgerPartyId, scope.id),
          eq(importReviewGap.entityKind, "purchase"),
          eq(importReviewGap.active, true),
          inArray(
            entityIdentity.shortcode,
            rows.map((row) => row.shortcode),
          ),
          sql`${importReviewGap.proposedFix}->>'kind' = ${"reconcile_source_order"}`,
          retainedOrderReviewAvailable(sql`${importReviewGap.proposedFix}`),
          sql`(${importReviewGap.expiresAt} IS NULL OR ${importReviewGap.expiresAt} > now() AT TIME ZONE 'UTC')`,
        ),
      )
      .orderBy(importReviewGap.createdAt, importReviewGap.id);
    const byRecord = new Map<string, string[]>();
    for (const { record, id } of reviews) {
      if (record === null) continue;
      const ids = byRecord.get(record) ?? [];
      ids.push(id);
      byRecord.set(record, ids);
    }
    return rows.flatMap((row) => {
      const reviewed = byRecord.get(row.shortcode);
      return reviewed
        ? [
            {
              record: row.shortcode,
              entity: row.entity,
              gap: row.reason,
              shared: row.shared ?? false,
              action: "purchase_import.prepare_reconciliation" as const,
              reviewIds: reviewed,
            },
          ]
        : [];
    });
  }
  const offered: Offer[] = [];
  const prepared = rows.filter(
    (row) =>
      row.cause?.reconciler === PREPARED_IMPORT_SCOPE &&
      row.cause.workClass === "agent_work",
  );
  if (prepared.length) {
    const receipts = await getDb(db)
      .selectDistinctOn([run.id], {
        record: run.shortcode,
        operation: runOperation.operationId,
        result: runOperation.result,
      })
      .from(run)
      .innerJoin(runOperation, eq(runOperation.runId, run.id))
      .where(
        and(
          inArray(
            run.shortcode,
            prepared.map((row) => row.shortcode),
          ),
          eq(run.actorUserId, scope.userId),
          eq(run.status, "running"),
          isNull(run.retiredAt),
          notDeleted(run),
          eq(runOperation.kind, "prepare_purchase_import"),
          eq(runOperation.state, "completed"),
        ),
      )
      .orderBy(run.id, desc(runOperation.completedAt), desc(runOperation.id));
    for (const row of prepared) {
      const receipt = receipts.find((item) => item.record === row.shortcode);
      const prepared = preparePurchaseImportOut.safeParse(receipt?.result);
      if (receipt && prepared.success && preparedImportReady(prepared.data))
        offered.push({
          record: row.shortcode,
          entity: row.entity,
          shared: row.shared,
          gap: row.reason,
          action: "run.commit_prepared",
          input: {
            runId: row.shortcode,
            prepareOperationId: receipt.operation,
            resolutions: [],
            operationId: `cohort-commit:${await sha256Hex(receipt.operation)}`,
          },
        });
    }
    return offered;
  }
  const selected = rows.filter((row) => row.cause?.workClass === "agent_work");
  const decisions = selected.length
    ? (
        await needsYou(db, {
          cohortOffers: true,
          actor: "agent",
          memberPartyId: scope.id,
          selected: selected.map((row) => ({
            entity: row.entity,
            shortcode: row.shortcode,
          })),
          limit: 100,
        })
      ).items
    : [];
  for (const row of rows) {
    if (row.cause && row.cause.workClass !== "agent_work") continue;
    const gap = decisions.find(
      (item) =>
        item.shortcode === row.shortcode &&
        item.reconciler === row.cause?.reconciler &&
        item.gapKind === row.cause?.gapKind &&
        item.workClass === "agent_work" &&
        item.actions.some((action) => cohortCanDecide(row.entity, action)),
    );
    if (gap) {
      offered.push({
        record: row.shortcode,
        entity: row.entity,
        shared: row.shared,
        gap: gap.firstGap,
        action: "machinery.decide",
        workClass: "agent_work",
        fields: gap.actions.flatMap((action) =>
          action.channel === "assignment" && action.field ? [action.field] : [],
        ),
        basis: { input: gap.firstGap, since: gap.since, actions: gap.actions },
      });
      continue;
    }
  }
  return offered;
}
type Group = {
  cause: string;
  workCause: string;
  source: string;
  count: number;
  page: (cursor?: string) => Promise<{
    records: GapRow[];
    nextCursor: string | null;
    partial?: boolean;
  }>;
};
async function lastCohort(db: Database, scope: ReadScope) {
  const [last] = await getDb(db)
    .select({
      id: run.id,
      status: run.status,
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
const EMPTY_COHORT_RETRY_MS = 60 * 60_000;

async function deferredCohortBases(
  db: Database,
  scope: ReadScope,
  now: number,
) {
  const q = getDb(db);
  const assignment = alias(runOperation, "assignment");
  const rows = await q
    .select({ basis: runOperation.inputFingerprint, endedAt: run.endedAt })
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
        notDeleted(run),
        inArray(run.status, ["needs_review", "failed", "dispatch_failed"]),
        gt(run.endedAt, new Date(now - EMPTY_COHORT_RETRY_MS)),
        notExists(
          q
            .select({ id: assignment.id })
            .from(assignment)
            .where(
              and(
                eq(assignment.runId, run.id),
                eq(assignment.kind, "member_session_assignment"),
                eq(assignment.state, "completed"),
              ),
            ),
        ),
      ),
    );
  const deferred = new Map<string, number>();
  for (const { basis, endedAt } of rows) {
    if (!endedAt) continue;
    const retryAt = endedAt.getTime() + EMPTY_COHORT_RETRY_MS;
    deferred.set(basis, Math.max(retryAt, deferred.get(basis) ?? 0));
  }
  return deferred;
}

async function cohortBasis(
  db: Database,
  cause: string,
  offers: [string, Offer][],
  previousId?: string,
) {
  const changes = await getDb(db)
    .select({
      code: entityIdentity.shortcode,
      inputAt: sql<
        string | null
      >`${cohortInputAt(sql`${entityIdentity.id}`, sql`${entityIdentity.kind} || ':' || ${entityIdentity.id}::text`, sql`${previousId ?? null}::uuid`)}::text`,
    })
    .from(entityIdentity)
    .where(
      inArray(
        entityIdentity.shortcode,
        offers.map(([code]) => code),
      ),
    )
    .orderBy(entityIdentity.shortcode);
  return sha256Hex(JSON.stringify([cause, offers, changes]));
}

async function selectCohort(
  db: Database,
  scope: ReadScope,
  previousId?: string,
) {
  let incomplete = false;
  const page = (cause?: string, cursor?: string) =>
    withWorkStatementLimit(6, () =>
      workRead<GapsPage>(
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
    const summary: GapsPage = await page(undefined, cursor ?? undefined);
    incomplete ||= Boolean(summary.partialReason);
    for (const cause of summary.causes) {
      if (cause.count === null) {
        incomplete = true;
        continue;
      }
      if (cause.count > 0 && cause.workClass === "agent_work")
        groups.push({
          workCause: cause.key,
          source: cause.source,
          cause: cause.key.startsWith(`kernel-gap/${PREPARED_IMPORT_SCOPE}/`)
            ? "Prepared file import"
            : cause.key,
          count: cause.count,
          page: async (after) => {
            const result = await page(cause.key, after);
            return {
              records: result.items,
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
        liveRecordAssignment(),
      ),
    );
  const held = new Set(leases.map((row) => row.code));
  const { rows: attempts } = await getDb(db).execute<{
    shortcode: string;
    cause: string;
  }>(sql`
    SELECT shortcode, cause FROM (${currentCohortWaits()}) owed WHERE attempted`);
  const attempted = new Set(
    attempts.map(({ shortcode, cause }) => JSON.stringify([shortcode, cause])),
  );
  const stops = await memberStops(db);
  const stoppedCauses = new Set(stops.map((stop) => stop.cause));
  for (const stop of stops) for (const code of stop.records) held.add(code);
  const deferred = await deferredCohortBases(db, scope, Date.now());
  let retryAt = Infinity;
  for (const group of groups.sort(
    (a, b) =>
      causePriority(a) - causePriority(b) ||
      b.count - a.count ||
      a.cause.localeCompare(b.cause),
  )) {
    if (stoppedCauses.has(group.cause)) continue;
    const unavailable = (record: string) =>
      held.has(record) ||
      attempted.has(JSON.stringify([record, group.workCause]));
    const available = new Map<string, Offer>();
    let after: string | null = null;
    do {
      const batch = await group.page(after ?? undefined);
      incomplete ||= Boolean(batch.partial);
      const offers = await workRead(
        db,
        (database) =>
          cohortOffers(
            database,
            scope,
            batch.records.filter((row) => !unavailable(row.shortcode)),
            group.source,
          ),
        () => null,
      );
      if (!offers) incomplete = true;
      for (const offer of offers ?? []) available.set(offer.record, offer);
      after = batch.nextCursor;
      const hasUnavailable = batch.records.some((row) =>
        unavailable(row.shortcode),
      );
      if (
        after &&
        !batch.partial &&
        available.size < PI_COHORT_RECORD_LIMIT &&
        hasUnavailable
      )
        continue;
      if (!available.size) break;
      while (available.size) {
        const cohort = [...available].slice(0, PI_COHORT_RECORD_LIMIT);
        const basis = await cohortBasis(db, group.cause, cohort, previousId);
        const retry = deferred.get(basis);
        if (!retry)
          return {
            best: {
              records: cohort.map(([id]) => id),
              work: cohort.map(([, offer]) => offer),
              cause: group.cause,
              workCause: group.workCause,
              basis,
            },
            incomplete,
            retryAt,
          };
        retryAt = Math.min(retryAt, retry);
        for (const [id] of cohort) available.delete(id);
        if (after && !batch.partial) break;
      }
      if (batch.partial) break;
    } while (after);
  }
  return { best: null, incomplete, retryAt };
}
/** Return a daytime deadline only when admission still owes a read. */
export async function admitAgentWork(db: Database) {
  const morning = workAdmissionQuietHoursEnd();
  if (morning) return { reason: "Quiet hours", at: morning };
  if (await readAutomaticAiStop(db))
    return { reason: "Automatic AI work was stopped", at: null };
  const reasons = new Set<string>();
  let partial = false;
  let nextRetry = Infinity;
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
    const selectedAt = new Date();
    const {
      best: next,
      incomplete,
      retryAt,
    } = await selectCohort(db, scope, previous?.id);
    partial ||= incomplete;
    nextRetry = Math.min(nextRetry, retryAt);
    if (!next) {
      if (incomplete)
        reasons.add("Waiting for remaining cause counts or record pages");
      if (Number.isFinite(retryAt))
        reasons.add(
          "Waiting to retry a cohort that ended without verified outcomes",
        );
      if (!incomplete && !Number.isFinite(retryAt))
        reasons.add("No eligible unleased cohort with new work");
      continue;
    }
    const actor = buildActorContext(scope.userId, "system");
    const admitted = await householdWrite(db, async (tx) => {
      const current = await lastCohort(tx, scope);
      if (
        current?.id !== previous?.id ||
        workAdmissionQuietHoursEnd() ||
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
    if (admitted) return { reason: "Admitted a cohort", at: null };
    reasons.add("The selection or admission authority changed before leasing");
    partial = true;
  }
  const reason = [...reasons].join(". ") || "No eligible member";
  if (partial) {
    nextRetry = Math.min(nextRetry, Date.now() + 30 * 60_000);
  }
  if (Number.isFinite(nextRetry)) {
    const retry = new Date(nextRetry);
    return { reason, at: quietHoursEnd(retry) ?? retry };
  }
  return { reason, at: null };
}

export async function settleCohortReceipts(
  db: Database,
  runId: RunId,
  includeChildSweep = false,
  expiry?: { at: Date; generation: string | null },
) {
  const [cohort] = await getDb(db)
    .select({ result: runOperation.result })
    .from(runOperation)
    .where(
      and(
        eq(runOperation.runId, runId),
        eq(runOperation.operationId, "cohort"),
      ),
    )
    .limit(1);
  const saved = z
    .object({ workCause: z.string().optional() })
    .safeParse(cohort?.result);
  const [source, reconciler, kind] = saved.success
    ? (saved.data.workCause ?? "").split("/")
    : [];
  const assignments = await cohortOutcomeAssignments(
    db,
    runId,
    includeChildSweep,
    expiry,
  );
  for (const assignment of assignments) {
    if (!assignment.userId || !assignment.party) continue;
    const { record, entityKind } = z
      .object({
        record: z.string(),
        entityKind: z.string(),
      })
      .parse(assignment.target);
    const since = new Date();
    const { readRecordWorkQueue } =
      await import("~/server/domains/work/service/work-queue-read");
    const work = await readRecordWorkQueue(db, {
      id: record,
      memberPartyId: assignment.party,
      memberOnly: true,
    });
    if (
      work.meta.incompleteSources?.length ||
      work.meta.incompleteDiagnosticSources?.length ||
      work.meta.incompleteProjectIds?.length ||
      work.items.some(
        (row) =>
          row.executor === "agent" &&
          (!source ||
            row.reasonKeys.includes(
              source === "email:email" ? "email_relevance_undecided" : source,
            )),
      )
    )
      continue;
    if (
      (
        await needsYou(db, {
          actor: "agent",
          cohortOffers: true,
          memberPartyId: assignment.party,
          selected: [{ entity: entityKind, shortcode: record }],
        })
      ).items.some(
        (row) =>
          !source ||
          (source === "kernel-gap" &&
            row.reconciler === reconciler &&
            row.gapKind === kind),
      )
    )
      continue;
    const actor = buildActorContext(assignment.userId, "system", { runId });
    try {
      await completeMemberSessionAssignment(
        db,
        actor,
        assignment.code,
        record,
        {
          generation: assignment.generation,
          expiredAt: expiry?.at,
          checkedAt: since,
        },
      );
    } catch (error) {
      if (
        !(
          error instanceof AppError &&
          (error.reason === "MACHINERY_DECISION_NOT_OFFERED" ||
            error.reason === "RECORD_WORK_STALE")
        )
      )
        throw error;
    }
  }
}
