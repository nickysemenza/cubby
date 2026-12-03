import { ledgerPartyId, type RunId } from "@cubby/schemas/identifiers";
import {
  mailboxDiscoveryInput,
  mailboxDiscoveryProgress,
  type MailboxDiscoveryScope,
  type MailboxDiscoveryProgress,
  MAIL_DISCOVERY_ADMISSION_WAIT,
} from "@cubby/schemas/mailbox-research";
import {
  RUN_ASK_OUTCOME_WAIT,
  runStatus,
  runPurpose,
} from "@cubby/schemas/run-fields";
import { and, eq, inArray, sql, or, isNull, notExists } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import { run } from "~/server/db/retained-tables";
import { historicalMailImportEnabledSql } from "~/server/domains/purchase-import/repo/mail-import-settings";
import {
  RUN_EXECUTE_PASS,
  runHasLivePass,
  runPassMemberRequestedSql,
} from "~/server/domains/run/repo/run-execution";
import { passRoutineSql } from "~/server/kernel/pass-timing";
import { firstStartAtSql } from "~/server/kernel/quiet-hours";

const pass = sql`p`;
const clock = sql`statement_timestamp() AT TIME ZONE 'UTC'`;

/** Admission precedes member, Run and Job locks; provider work never holds it. */
export async function lockMailDiscoveryAdmission(
  db: Database,
  input: { ledgerPartyId: string; mailboxId: string },
): Promise<void> {
  await getDb(db).execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(
    'cubby-mail-discovery:' || ${input.ledgerPartyId}::uuid::text || ':' || ${input.mailboxId}, 0))`);
}

/** Resolve immutable mailbox identity before taking a Run lock, then revalidate it. */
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

/** Explicit readmission may narrow a frozen targeted page, never its source inputs. */
export function retainedMailDiscoveryScope(
  input: Pick<
    typeof run.$inferSelect,
    "input" | "progress" | "status" | "failureCode"
  >,
): MailboxDiscoveryScope {
  const declared = mailboxDiscoveryInput.parse(input.input);
  const progress = mailboxDiscoveryProgress.parse(input.progress);
  if (declared.controlled) return { kind: "mailbox" };
  if (input.failureCode === RUN_ASK_OUTCOME_WAIT && progress.page?.scopedKey)
    return { kind: "query", key: progress.page.scopedKey };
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
  (${run.input}->>'controlled' IS NULL AND (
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

type MailDiscoveryOwner = Pick<
  typeof run.$inferSelect,
  "id" | "status" | "failureCode" | "createdAt"
> & {
  progress: MailboxDiscoveryProgress | null;
  controlled: boolean;
  memberRequested: boolean;
  pageScopedKey: string | null;
  live: boolean;
  admissionReady: boolean;
};

async function readMailDiscoveryOwners(
  db: Database,
  input: { ledgerPartyId: string; mailboxId: string },
): Promise<MailDiscoveryOwner[]> {
  const successor = alias(run, "mail_admission_successor");
  const execution = {
    id: sql`${run.id}`,
    purpose: sql`${run.purpose}`,
    generation: sql`${run.progress}->>'attempt'`,
  };
  // includes-deleted: a running legacy writer occupies the mailbox until it stops.
  // Compare mailboxId in JS so status-matched candidates do not detoast input
  // before the Pass filters reject most rows.
  const rows = await getDb(db)
    .select({
      id: run.id,
      createdAt: run.createdAt,
      mailboxId: sql<string | null>`${run.input}->>'mailboxId'`,
      historyEnabled: historicalMailImportEnabledSql(),
      historical: historicalMailDiscoverySql(),
      status: run.status,
      failureCode: run.failureCode,
      controlled: sql<boolean>`${run.input}->'controlled' IS NOT NULL`,
      memberRequested: runPassMemberRequestedSql(sql`${run.id}::text`),
      live: sql<boolean>`(${notDeleted(run)} AND ${run.retiredAt} IS NULL AND ${runHasLivePass(execution)})`,
      admissionReady: sql<boolean>`coalesce((SELECT ${firstStartAtSql(
        clock,
        passRoutineSql(pass),
      )} <= ${clock} FROM "Pass" p
        WHERE p.name=${RUN_EXECUTE_PASS} AND p.key=${run.id}::text), true)`,
      pageScopedKey: sql<
        string | null
      >`${run.progress}->${mailboxDiscoveryProgress.keyof().enum.page}->>'scopedKey'`,
      progress: sql<unknown>`jsonb_strip_nulls(jsonb_build_object(
        'attempt', ${run.progress}->'attempt', 'phase', ${run.progress}->'phase',
        'discoveryScope', ${run.progress}->'discoveryScope',
        'admissionClass', ${run.progress}->'admissionClass',
        'admissionRecovery', ${run.progress}->'admissionRecovery',
        'databaseRetry', ${run.progress}->'databaseRetry',
        'admissionRequestedAt', ${run.progress}->'admissionRequestedAt'))`,
    })
    .from(run)
    .where(
      and(
        eq(run.purpose, runPurpose.enum.mail_discovery),
        eq(run.ledgerPartyId, ledgerPartyId.parse(input.ledgerPartyId)),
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
                eq(run.failureCode, "controlled_mail_queued"),
              ),
              and(
                eq(run.status, runStatus.enum.paused),
                inArray(run.failureCode, [
                  MAIL_DISCOVERY_ADMISSION_WAIT,
                  RUN_ASK_OUTCOME_WAIT,
                ]),
                runHasLivePass(execution),
              ),
              and(
                eq(run.status, runStatus.enum.failed),
                eq(run.failureCode, "job_failed"),
                runHasLivePass({ ...execution, requireAttempt: true }),
              ),
            ),
          ),
        ),
      ),
    );
  return rows.flatMap(({ mailboxId, historyEnabled, historical, ...owner }) => {
    if (
      mailboxId !== input.mailboxId ||
      (!historyEnabled && historical && owner.status !== "running")
    )
      return [];
    return [
      {
        ...owner,
        progress:
          mailboxDiscoveryProgress.safeParse(owner.progress).data ?? null,
      },
    ];
  });
}

const broadScope = (scope: MailboxDiscoveryScope | undefined) =>
  scope?.kind === "mailbox" && scope.mode === "broad";

/** A parked page owns its coverage cursor while it waits for a member. */
function parkedAskOwnsScope(
  owner: MailDiscoveryOwner,
  scope: MailboxDiscoveryScope,
): boolean {
  if (owner.status !== "paused" || owner.failureCode !== RUN_ASK_OUTCOME_WAIT)
    return false;
  const declared = owner.progress?.discoveryScope;
  const queryKey =
    owner.pageScopedKey ?? (declared?.kind === "query" ? declared.key : null);
  return scope.kind === "query"
    ? queryKey === scope.key
    : queryKey === null && broadScope(declared) === broadScope(scope);
}

/** Coalesce queued demand for the same discovery scope on this mailbox. */
export async function findQueuedDiscoveryScope(
  db: Database,
  input: {
    ledgerPartyId: string;
    mailboxId: string;
    scope: MailboxDiscoveryScope;
  },
): Promise<RunId | null> {
  return (
    (await readMailDiscoveryOwners(db, input)).find((owner) => {
      const progress = owner.progress;
      const scope = progress?.discoveryScope;
      const broad = broadScope(input.scope);
      return (
        (broad ? owner.live : owner.status !== "running") &&
        owner.failureCode !== RUN_ASK_OUTCOME_WAIT &&
        (broad || progress?.admissionClass === "automatic") &&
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
type AdmissionDecision =
  | "available"
  | "capacity"
  | "broad_busy"
  | typeof RUN_ASK_OUTCOME_WAIT;

/**
 * One active discovery Run per mailbox. Call only while holding this mailbox's
 * admission lock in the same transaction.
 */
export async function mailDiscoveryAdmission(
  db: Database,
  input: AdmissionRequest & { ledgerPartyId: string; mailboxId: string },
): Promise<AdmissionDecision> {
  return admissionDecision(await readMailDiscoveryOwners(db, input), input);
}

type RunningOrder = { live: number; tier: number; at: string; id: string };

const runningOrder = (owner: MailDiscoveryOwner): RunningOrder => ({
  live: owner.live ? 1 : 0,
  tier: ownerOrder(owner).tier,
  at: owner.createdAt.toISOString(),
  id: owner.id,
});

function compareRunningOrder(left: RunningOrder, right: RunningOrder) {
  if (left.live !== right.live) return left.live - right.live;
  if (left.tier !== right.tier) return left.tier - right.tier;
  if (left.at !== right.at) return left.at < right.at ? -1 : 1;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/**
 * Enforce single-active admission among Runs already `running` on the same
 * mailbox (for example across a deploy while the DB trigger permits multiple
 * running scopes). Call only while holding this mailbox's admission lock.
 */
export async function mailDiscoveryActiveConflict(
  db: Database,
  input: { ledgerPartyId: string; mailboxId: string; runId: RunId },
): Promise<"broad_busy" | "capacity" | null> {
  const running = (await readMailDiscoveryOwners(db, input)).filter(
    (owner) => owner.status === "running",
  );
  if (running.length <= 1) return null;
  const self = running.find((owner) => owner.id === input.runId);
  if (!self) return null;
  const selfOrder = runningOrder(self);
  const preceding = running.filter(
    (owner) =>
      owner.id !== input.runId &&
      compareRunningOrder(runningOrder(owner), selfOrder) < 0,
  );
  if (!preceding.length) return null;
  return preceding.some((owner) => owner.live && broadScope(scopeOf(owner)))
    ? "broad_busy"
    : "capacity";
}

function scopeOf(owner: MailDiscoveryOwner): MailboxDiscoveryScope {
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

const ownerOrder = (owner: MailDiscoveryOwner) => ({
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

type AdmissionOrder = { tier: number; at: string; id: string };

function compareAdmissionOrder(left: AdmissionOrder, right: AdmissionOrder) {
  if (left.tier !== right.tier) return left.tier - right.tier;
  if (left.at !== right.at) return left.at < right.at ? -1 : 1;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function readyQueueOwners(owners: MailDiscoveryOwner[]) {
  const observedAt = new Date().toISOString();
  return owners.filter(
    (owner) =>
      owner.status !== "running" &&
      owner.admissionReady &&
      (owner.progress?.databaseRetry?.until ?? "") <= observedAt &&
      owner.failureCode !== RUN_ASK_OUTCOME_WAIT &&
      !owners.some((parked) => parkedAskOwnsScope(parked, scopeOf(owner))),
  );
}

function requestOrder(
  owners: MailDiscoveryOwner[],
  input: AdmissionRequest,
): AdmissionOrder {
  const candidate = owners.find((owner) => owner.id === input.runId);
  return {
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
}

function admissionDecision(
  owners: MailDiscoveryOwner[],
  input: AdmissionRequest,
): AdmissionDecision {
  const active = owners.filter(
    (owner) => owner.id !== input.runId && owner.status === "running",
  );
  if (
    owners.some(
      (owner) =>
        owner.id !== input.runId && parkedAskOwnsScope(owner, input.scope),
    )
  )
    return RUN_ASK_OUTCOME_WAIT;
  if (active.some((owner) => broadScope(scopeOf(owner)))) return "broad_busy";
  if (active.length > 0) return "capacity";
  const queued = readyQueueOwners(owners).filter(
    (owner) => owner.id !== input.runId,
  );
  const order = requestOrder(owners, input);
  if (
    queued.some((owner) => compareAdmissionOrder(ownerOrder(owner), order) < 0)
  )
    return "capacity";
  return "available";
}

/**
 * The next queued waiter a vacancy on this mailbox can admit now (at most one
 * active discovery Run per mailbox). Quiet-hours waiters released after a broad
 * crawl leaves still keep their normal quiet-hours gate. Call only while
 * holding this mailbox's admission lock, after the releasing Run's status write.
 */
export async function mailDiscoveryWaitersToRelease(
  db: Database,
  input: { ledgerPartyId: string; mailboxId: string; except?: RunId },
): Promise<RunId[]> {
  const owners = await readMailDiscoveryOwners(db, input);
  const observedAt = new Date().toISOString();
  const waiting = owners.filter(
    (owner) =>
      owner.id !== input.except &&
      owner.status === "paused" &&
      owner.failureCode === MAIL_DISCOVERY_ADMISSION_WAIT &&
      (owner.progress?.databaseRetry?.until ?? "") <= observedAt,
  );
  const waiters = waiting
    .filter((owner) => owner.admissionReady)
    .sort((left, right) =>
      compareAdmissionOrder(ownerOrder(left), ownerOrder(right)),
    );
  const released: RunId[] = [];
  let admittedBroad = false;
  for (const waiter of waiters) {
    const scope = scopeOf(waiter);
    const recovery = waiter.progress?.admissionClass !== "automatic";
    if (
      admissionDecision(owners, {
        scope,
        runId: waiter.id,
        recovery,
      }) !== "available"
    )
      continue;
    released.push(waiter.id);
    admittedBroad = broadScope(scope);
    break;
  }
  // The broad-slot wait has no timer. After the broad owner leaves, re-arm
  // sleepers so the Pass's ordinary quiet-hours gate can wake them in daylight.
  if (
    !admittedBroad &&
    !owners.some(
      (owner) =>
        owner.id !== input.except &&
        owner.status === "running" &&
        broadScope(scopeOf(owner)),
    )
  )
    released.push(
      ...waiting
        .filter(
          (owner) =>
            !owner.admissionReady &&
            owner.progress?.admissionRecovery?.reason === "broad_busy",
        )
        .map((owner) => owner.id),
    );
  return released;
}

/**
 * The request time that puts `runId` ahead of every other queued owner of
 * this mailbox. Call only while holding this mailbox's admission lock.
 */
export async function mailDiscoveryLineFront(
  db: Database,
  input: { ledgerPartyId: string; mailboxId: string; runId: RunId },
  now = new Date(),
): Promise<string> {
  const owners = await readMailDiscoveryOwners(db, input);
  const earliest = owners
    .filter((owner) => owner.id !== input.runId && owner.status !== "running")
    .map((owner) => owner.progress?.admissionRequestedAt)
    .filter((at): at is string => Boolean(at))
    .sort()[0];
  return earliest && Date.parse(earliest) <= now.getTime()
    ? new Date(Date.parse(earliest) - 1).toISOString()
    : now.toISOString();
}
