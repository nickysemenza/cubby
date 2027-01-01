import { ledgerPartyId, type RunId } from "@cubby/schemas/identifiers";
import {
  mailboxDiscoveryInput,
  mailboxDiscoveryProgress,
  type MailboxDiscoveryScope,
  type MailboxDiscoveryProgress,
  MAIL_DISCOVERY_ADMISSION_WAIT,
} from "@cubby/schemas/mailbox-research";
import {
  runCause,
  runStatus,
  runPurpose,
  runTrigger,
} from "@cubby/schemas/run-fields";
import {
  HOUSEHOLD_TIMEZONE,
  QUIET_HOURS_END,
  QUIET_HOURS_START,
} from "@cubby/schemas/values/client-constants";
import { and, eq, sql, or, isNull, notExists, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { runHasLivePass } from "~/domains/run/server/repo/run-execution";
import { historicalMailImportEnabledSql } from "~/server/db/computed/mail-history";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import { run } from "~/server/db/retained-tables";
import { sqlEnumConstant } from "~/server/db/sql-enum";

/** Written only by earlier releases, which parked a controlled request before its first attempt. */
export const LEGACY_CONTROLLED_MAIL_WAIT = "controlled_mail_queued";
export const MAIL_DISCOVERY_NEW_MAIL_RULE =
  "Scans each connected Gmail mailbox for newly arrived messages on schedule.";
export const MAIL_DISCOVERY_HISTORICAL_RULE =
  "Resumes searches already in progress. Member priority can move up eligible new searches. Historical search runs when enabled or requested by a member.";

/**
 * A queued discovery's place in line. Earlier releases saved none for a parked
 * controlled request, so its creation stands in; a shared blank would leave two
 * of them ordered by random id.
 */
export const admissionRequestedAtSql = () => sql<
  string | null
>`coalesce(${run.progress}->>'admissionRequestedAt',
  CASE WHEN ${run.failureCode} = ${LEGACY_CONTROLLED_MAIL_WAIT}
    THEN to_char(${run.createdAt}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END)`;

const PASS_MEMBER_KEY = "memberRequestedAt";

function firstStartAtSql(free: SQL, automatic: SQL): SQL {
  const local = sql`timezone(${HOUSEHOLD_TIMEZONE}, greatest(${free} AT TIME ZONE 'UTC', statement_timestamp()))`;
  return sql`(CASE WHEN ${free} IS NULL OR NOT (${automatic}) OR NOT isfinite(${free}) THEN ${free}
    WHEN extract(hour FROM ${local}) < ${QUIET_HOURS_END} OR extract(hour FROM ${local}) >= ${QUIET_HOURS_START}
    THEN (((${local})::date + (extract(hour FROM ${local}) >= ${QUIET_HOURS_START})::int
      + make_interval(hours => ${QUIET_HOURS_END})) AT TIME ZONE ${HOUSEHOLD_TIMEZONE}) AT TIME ZONE 'UTC'
    ELSE ${free} END)`;
}

const clock = sql`statement_timestamp() AT TIME ZONE 'UTC'`;
const memberCause = sqlEnumConstant(runCause, "member_request");
const manualTrigger = sqlEnumConstant(runTrigger, "manual");
const foregroundTrigger = sqlEnumConstant(runTrigger, "foreground");
const runMemberRequestedSql = sql<boolean>`(
  (${run.progress}->>${PASS_MEMBER_KEY}) IS NOT NULL
  OR ${run.cause} = ${memberCause}
  OR ${run.trigger} IN (${manualTrigger}, ${foregroundTrigger})
)`;

/** One transaction-scoped advisory lock per mailbox serializes discovery admission. */
export async function lockMailDiscoveryAdmission(
  db: Database,
  input: { ledgerPartyId: string; mailboxId: string },
): Promise<void> {
  await getDb(db).execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(
    'cubby-mail-discovery:' || ${input.ledgerPartyId}::uuid::text || ':' || ${input.mailboxId}, 0))`);
}

/** Resolve immutable mailbox identity before taking a Run lock, then lock the mailbox. */
export async function lockMailDiscoveryRunAdmission(
  db: Database,
  runId: RunId,
): Promise<{ ledgerPartyId: string; mailboxId: string } | null> {
  const [owner] = await getDb(db)
    .select({
      purpose: run.purpose,
      ledgerPartyId: run.ledgerPartyId,
      mailboxId: sql<unknown>`${run.input}->'mailboxId'`,
    })
    .from(run)
    .where(eq(run.id, runId));
  if (owner?.purpose !== "mail_discovery") return null;
  if (!owner.ledgerPartyId)
    throw new Error("Mail discovery has no member scope");
  const identity = {
    ledgerPartyId: owner.ledgerPartyId,
    mailboxId: mailboxDiscoveryInput.shape.mailboxId.parse(owner.mailboxId),
  };
  await lockMailDiscoveryAdmission(db, identity);
  return identity;
}

/** Derive a Run's discovery scope from its frozen input and progress. */
export function retainedMailDiscoveryScope(
  input: Pick<
    typeof run.$inferSelect,
    "input" | "progress" | "status" | "failureCode"
  >,
): MailboxDiscoveryScope {
  const declared = mailboxDiscoveryInput.parse(input.input);
  const progress = mailboxDiscoveryProgress.parse(input.progress);
  if (declared.controlled) return { kind: "mailbox" };
  if (progress.discoveryScope) {
    if (
      input.status === "paused" &&
      input.failureCode === MAIL_DISCOVERY_ADMISSION_WAIT &&
      progress.discoveryScope.kind === "mailbox" &&
      !progress.discoveryScope.mode &&
      progress.admissionClass === "automatic" &&
      progress.phase === "paused" &&
      !progress.page
    )
      return { kind: "mailbox", mode: "new_mail" };
    return progress.discoveryScope;
  }
  return progress.page?.scopedKey
    ? { kind: "query", key: progress.page.scopedKey }
    : { kind: "mailbox" };
}

export const historicalMailDiscoverySql = () => sql<boolean>`
  (${run.input}->>'controlled' IS NULL
    AND ${run.input}->>'backfillStep' IS NULL
    AND (
    ${run.progress} #>> '{discoveryScope,kind}' = 'query' OR
    ${run.progress} #>> '{discoveryScope,mode}' = ${"broad"} OR
    ${run.progress} #>> '{page,scopedKey}' IS NOT NULL
  ))`;

export async function historyDisabledForRun(db: Database, id: RunId) {
  const [row] = await getDb(db)
    .select({
      disabled: sql<boolean>`${historicalMailDiscoverySql()} AND NOT ${historicalMailImportEnabledSql()}`,
    })
    .from(run)
    .where(eq(run.id, id));
  return row?.disabled === true;
}

type MailboxDiscoveryRun = Pick<
  typeof run.$inferSelect,
  "id" | "status" | "failureCode"
> & {
  progress: MailboxDiscoveryProgress | null;
  controlled: boolean;
  memberRequested: boolean;
  pageScopedKey: string | null;
  live: boolean;
  admissionReady: boolean;
};

const broadScope = (scope: MailboxDiscoveryScope | undefined) =>
  scope?.kind === "mailbox" && scope.mode === "broad";

function scopeOf(owner: MailboxDiscoveryRun): MailboxDiscoveryScope {
  if (owner.controlled) return { kind: "mailbox" };
  return (
    owner.progress?.discoveryScope ??
    (owner.status !== "running" && owner.pageScopedKey
      ? { kind: "query", key: owner.pageScopedKey }
      : { kind: "mailbox" })
  );
}

const admissionTier = (scope: MailboxDiscoveryScope, preferred: boolean) =>
  broadScope(scope) ? 1 : scope.kind === "query" && !preferred ? 2 : 0;

type WaiterOrder = { tier: number; at: string; id: string };

const waiterOrder = (owner: MailboxDiscoveryRun): WaiterOrder => ({
  tier: admissionTier(
    scopeOf(owner),
    owner.memberRequested ||
      owner.controlled ||
      owner.failureCode === "job_failed" ||
      owner.progress?.admissionClass !== "automatic",
  ),
  at: owner.progress?.admissionRequestedAt ?? "",
  id: owner.id,
});

const compareWaiterOrder = (left: WaiterOrder, right: WaiterOrder) =>
  left.tier !== right.tier
    ? left.tier - right.tier
    : left.at !== right.at
      ? left.at < right.at
        ? -1
        : 1
      : left.id < right.id
        ? -1
        : left.id > right.id
          ? 1
          : 0;

async function readMailboxDiscoveryRuns(
  db: Database,
  input: { ledgerPartyId: string; mailboxId: string; now?: Date },
): Promise<MailboxDiscoveryRun[]> {
  const effectiveClock = input.now
    ? sql`${input.now.toISOString()}::timestamp`
    : clock;
  const successor = alias(run, "mail_admission_successor");
  const execution = {
    id: sql`${run.id}`,
    purpose: sql`${run.purpose}`,
    generation: sql`${run.progress}->>'attempt'`,
  };
  const rows = await getDb(db)
    .select({
      id: run.id,
      historyEnabled: historicalMailImportEnabledSql(),
      historical: historicalMailDiscoverySql(),
      status: run.status,
      failureCode: run.failureCode,
      controlled: sql<boolean>`${run.input}->'controlled' IS NOT NULL`,
      memberRequested: runMemberRequestedSql,
      live: sql<boolean>`(${notDeleted(run)} AND ${run.retiredAt} IS NULL AND ${runHasLivePass(execution)})`,
      admissionReady: sql<boolean>`(${firstStartAtSql(effectiveClock, sql`NOT ${runMemberRequestedSql}`)} <= ${effectiveClock})`,
      pageScopedKey: sql<
        string | null
      >`${run.progress}->${mailboxDiscoveryProgress.keyof().enum.page}->>'scopedKey'`,
      progress: sql<unknown>`jsonb_strip_nulls(jsonb_build_object(
        'attempt', ${run.progress}->'attempt', 'phase', ${run.progress}->'phase',
        'discoveryScope', ${run.progress}->'discoveryScope',
        'admissionClass', ${run.progress}->'admissionClass',
        'admissionRecovery', ${run.progress}->'admissionRecovery',
        'databaseRetry', ${run.progress}->'databaseRetry',
        'admissionRequestedAt', ${admissionRequestedAtSql()}))`,
    })
    .from(run)
    .where(
      and(
        eq(run.purpose, runPurpose.enum.mail_discovery),
        eq(run.ledgerPartyId, ledgerPartyId.parse(input.ledgerPartyId)),
        sql`${run.input}->>'mailboxId' = ${input.mailboxId}`,
        or(
          eq(run.status, runStatus.enum.running),
          and(
            notDeleted(run),
            isNull(run.retiredAt),
            notExists(
              getDb(db)
                .select({ id: successor.id })
                .from(successor)
                .where(
                  and(
                    eq(successor.predecessorRunId, run.id),
                    notDeleted(successor),
                  ),
                ),
            ),
            or(
              and(
                eq(run.status, runStatus.enum.paused),
                eq(run.failureCode, LEGACY_CONTROLLED_MAIL_WAIT),
              ),
              and(
                eq(run.status, runStatus.enum.paused),
                eq(run.failureCode, MAIL_DISCOVERY_ADMISSION_WAIT),
                runHasLivePass(execution),
              ),
            ),
          ),
        ),
      ),
    );
  return rows.flatMap(({ historyEnabled, historical, ...owner }) => {
    if (!historyEnabled && historical && owner.status !== "running") return [];
    return [
      {
        ...owner,
        progress:
          mailboxDiscoveryProgress.safeParse(owner.progress).data ?? null,
      },
    ];
  });
}

/**
 * Coalesce queued demand for the same discovery scope on this mailbox. A
 * controlled request is its own demand: it never stands in for another search.
 */
export async function findQueuedDiscoveryScope(
  db: Database,
  input: {
    ledgerPartyId: string;
    mailboxId: string;
    scope: MailboxDiscoveryScope;
  },
): Promise<RunId | null> {
  const broad = broadScope(input.scope);
  return (
    (await readMailboxDiscoveryRuns(db, input)).find((owner) => {
      const scope = owner.progress?.discoveryScope;
      return (
        !owner.controlled &&
        (broad ? owner.live : owner.status !== "running") &&
        (broad || owner.progress?.admissionClass === "automatic") &&
        (input.scope.kind === "query"
          ? scope?.kind === "query" && scope.key === input.scope.key
          : scope?.kind === "mailbox" && broadScope(scope) === broad)
      );
    })?.id ?? null
  );
}

type AdmissionRequest = {
  scope: MailboxDiscoveryScope;
  runId?: RunId;
  recovery: boolean;
  memberRequested?: boolean;
};

type AdmissionDecision = "available" | "capacity" | "broad_busy";

function decideAdmission(
  owners: MailboxDiscoveryRun[],
  input: AdmissionRequest,
  now: Date,
): AdmissionDecision {
  const active = owners.filter(
    (owner) => owner.id !== input.runId && owner.status === "running",
  );
  if (active.some((owner) => broadScope(scopeOf(owner)))) return "broad_busy";
  if (active.length > 0) return "capacity";
  const observedAt = now.toISOString();
  const candidate = owners.find((owner) => owner.id === input.runId);
  const selfOrder: WaiterOrder = {
    tier: admissionTier(
      input.scope,
      input.recovery ||
        Boolean(
          input.memberRequested ||
          candidate?.memberRequested ||
          candidate?.controlled,
        ),
    ),
    at:
      candidate && candidate.status !== "running"
        ? (candidate.progress?.admissionRequestedAt ?? "")
        : "\uffff",
    id: input.runId ?? "",
  };
  const ahead = owners.some(
    (owner) =>
      owner.id !== input.runId &&
      owner.status !== "running" &&
      owner.admissionReady &&
      (owner.progress?.databaseRetry?.until ?? "") <= observedAt &&
      compareWaiterOrder(waiterOrder(owner), selfOrder) < 0,
  );
  return ahead ? "capacity" : "available";
}

/**
 * Simple one-active-sync-per-mailbox check. Call while holding this mailbox's
 * admission advisory lock in the same transaction.
 */
export async function mailDiscoveryAdmission(
  db: Database,
  input: AdmissionRequest & {
    ledgerPartyId: string;
    mailboxId: string;
    now?: Date;
  },
): Promise<AdmissionDecision> {
  const now = input.now ?? new Date();
  return decideAdmission(
    await readMailboxDiscoveryRuns(db, { ...input, now }),
    input,
    now,
  );
}

/**
 * Resolve a race where two Runs are both `running` on the same mailbox: keep
 * the earliest live Run and yield the other. Call under the mailbox lock.
 */
export async function mailDiscoveryActiveConflict(
  db: Database,
  input: { ledgerPartyId: string; mailboxId: string; runId: RunId },
): Promise<"broad_busy" | "capacity" | null> {
  const running = (await readMailboxDiscoveryRuns(db, input))
    .filter((owner) => owner.status === "running")
    .sort((left, right) => {
      if (left.live !== right.live) return left.live ? -1 : 1;
      return compareWaiterOrder(waiterOrder(left), waiterOrder(right));
    });
  if (running.length <= 1 || running[0]?.id === input.runId) return null;
  const winner = running[0]!;
  return winner.live && broadScope(scopeOf(winner)) ? "broad_busy" : "capacity";
}

/** A place after every queued discovery, so requests made in one instant keep their order. */
export async function mailDiscoveryLineBack(
  db: Database,
  input: { ledgerPartyId: string; mailboxId: string },
  now = new Date(),
): Promise<string> {
  const latest = Math.max(
    ...(await readMailboxDiscoveryRuns(db, input))
      .map((owner) => Date.parse(owner.progress?.admissionRequestedAt ?? ""))
      .filter(Number.isFinite),
    now.getTime() - 1,
  );
  return new Date(latest + 1).toISOString();
}

/** Place `runId` at the front of this mailbox's admission queue. */
export async function mailDiscoveryLineFront(
  db: Database,
  input: { ledgerPartyId: string; mailboxId: string; runId: RunId },
  now = new Date(),
): Promise<string> {
  const earliest = (await readMailboxDiscoveryRuns(db, input))
    .filter((owner) => owner.id !== input.runId && owner.status !== "running")
    .map((owner) => owner.progress?.admissionRequestedAt)
    .filter((at): at is string => Boolean(at))
    .sort()[0];
  return earliest && Date.parse(earliest) <= now.getTime()
    ? new Date(Date.parse(earliest) - 1).toISOString()
    : now.toISOString();
}
