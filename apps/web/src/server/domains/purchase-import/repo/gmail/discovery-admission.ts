import { ledgerPartyId, type RunId } from "@cubby/schemas/identifiers";
import { askState, kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import {
  mailboxDiscoveryInput,
  mailboxDiscoveryProgress,
  type MailboxDiscoveryScope,
  type MailboxDiscoveryProgress,
  MAIL_DISCOVERY_CAPACITY,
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
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import { run } from "~/server/db/retained-tables";
import { historicalMailImportEnabledSql } from "~/server/domains/purchase-import/repo/mail-import-settings";
import {
  RUN_EXECUTE_PASS,
  runHasLivePass,
  runPassMemberRequestedSql,
} from "~/server/domains/run/repo/run-execution";
import {
  askEligibleAt,
  passEligibleAt,
  passRoutineSql,
  runOwnedPassRoutineSql,
} from "~/server/kernel/pass-timing";
import { firstStartAtSql } from "~/server/kernel/quiet-hours";

export const MAIL_DISCOVERY_SLOT_WAIT_MS = 3 * 60_000;
const slotWait = sql`make_interval(secs => ${MAIL_DISCOVERY_SLOT_WAIT_MS / 1000})`;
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
    // Authorization also pauses initialization before a page freezes; only
    // the admission-wait owner establishes legacy queued history intent.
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

export function isHistoricalMailDiscovery(
  row: Pick<
    typeof run.$inferSelect,
    "input" | "progress" | "status" | "failureCode"
  >,
): boolean {
  const input = mailboxDiscoveryInput.safeParse(row.input).data;
  const progress = mailboxDiscoveryProgress.safeParse(row.progress).data;
  if (!input || input.controlled || !progress) return false;
  const scope = progress.discoveryScope;
  return (
    scope?.kind === "query" ||
    (scope?.kind === "mailbox" && scope.mode === "broad") ||
    Boolean(progress.page?.scopedKey)
  );
}

export const historicalMailDiscoverySql = () => sql<boolean>`
  (${run.input}->>'controlled' IS NULL AND (
    ${run.progress} #>> '{discoveryScope,kind}' = 'query' OR
    ${run.progress} #>> '{discoveryScope,mode}' = ${"broad"} OR
    ${run.progress} #>> '{page,scopedKey}' IS NOT NULL
  ))`;

type MailDiscoveryOwner = Pick<
  typeof run.$inferSelect,
  "id" | "status" | "failureCode"
> & {
  progress: MailboxDiscoveryProgress | null;
  historyOnly: boolean;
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
  // includes-deleted: a running legacy writer occupies capacity until it stops.
  // The mailbox is compared on returned rows: as a WHERE predicate it would
  // detoast each status-matched candidate's input, query roster included,
  // before the Pass filters reject most of them.
  const rows = await getDb(db)
    .select({
      id: run.id,
      mailboxId: sql<string | null>`${run.input}->>'mailboxId'`,
      historyEnabled: historicalMailImportEnabledSql(),
      historical: historicalMailDiscoverySql(),
      status: run.status,
      failureCode: run.failureCode,
      controlled: sql<boolean>`${run.input}->'controlled' IS NOT NULL`,
      memberRequested: runPassMemberRequestedSql(sql`${run.id}::text`),
      live: sql<boolean>`(${notDeleted(run)} AND ${run.retiredAt} IS NULL AND ${runHasLivePass(execution)})`,
      // A vacancy can bring an admission recheck forward, but cannot open a
      // closed routine window or shorten a sleeping slot's deadline.
      // Connection retry deadlines are checked separately in the Run queue.
      admissionReady: sql<boolean>`coalesce((SELECT ${firstStartAtSql(
        sql`CASE WHEN ${run.progress} ? 'slotYield'
          THEN p."availableAt" ELSE ${clock} END`,
        passRoutineSql(pass),
      )} <= ${clock} FROM "Pass" p
        WHERE p.name=${RUN_EXECUTE_PASS} AND p.key=${run.id}::text), true)`,
      hasFrozenPage: sql<boolean>`${run.progress}->${mailboxDiscoveryProgress.keyof().enum.page} IS NOT NULL`,
      pageScopedKey: sql<
        string | null
      >`${run.progress}->${mailboxDiscoveryProgress.keyof().enum.page}->>'scopedKey'`,
      // Frozen pages contain full coverage; admission needs only these fields.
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
    const progress =
      mailboxDiscoveryProgress.safeParse(owner.progress).data ?? null;
    return [
      {
        ...owner,
        progress,
        // Ordinary mailbox owners are pinned to history by the listing path.
        historyOnly:
          progress?.discoveryScope?.kind === "mailbox" &&
          progress.admissionClass === "automatic" &&
          !owner.controlled &&
          !owner.pageScopedKey &&
          (progress.discoveryScope.mode === "new_mail" ||
            (!progress.discoveryScope.mode &&
              owner.status === "paused" &&
              owner.failureCode === MAIL_DISCOVERY_ADMISSION_WAIT &&
              progress.phase === "paused" &&
              !owner.hasFrozenPage)),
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

/** Coalesce normal history demand while independent query owners finish. */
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
  claimed?: boolean;
};
type AdmissionDecision =
  | "available"
  | "scope_busy"
  | "capacity"
  | "broad_busy"
  | typeof RUN_ASK_OUTCOME_WAIT;

/** Call only while holding this mailbox's admission lock in the same transaction. */
export async function mailDiscoveryAdmission(
  db: Database,
  input: AdmissionRequest & { ledgerPartyId: string; mailboxId: string },
): Promise<AdmissionDecision> {
  const owners = await readMailDiscoveryOwners(db, input);
  const decision = admissionDecision(owners, input);
  const requester = owners.find((owner) => owner.id === input.runId);
  if (
    (decision === "capacity" || decision === "scope_busy") &&
    requester?.status === "paused" &&
    (input.claimed || (input.memberRequested && requester.live))
  )
    return (await yieldSleepingOwners(db, owners, input)).length
      ? "available"
      : decision;
  return decision;
}

/** The caller holds the mailbox lock. Lock Run rows before their Pass rows. */
async function yieldSleepingOwners(
  db: Database,
  owners: MailDiscoveryOwner[],
  input: AdmissionRequest,
): Promise<RunId[]> {
  const order = requestOrder(owners, input);
  if (
    readyQueueOwners(owners).some(
      (owner) =>
        owner.id !== input.runId &&
        compareAdmissionOrder(ownerOrder(owner), order) < 0,
    )
  )
    return [];
  if (
    admissionDecision(
      owners.filter((owner) => owner.status !== "running"),
      input,
    ) !== "available"
  )
    return [];
  const requestedKey = input.scope.kind === "query" ? input.scope.key : null;
  const ids = owners
    .filter(
      (owner) =>
        owner.status === "running" &&
        owner.live &&
        !owner.memberRequested &&
        (!requestedKey || owner.pageScopedKey !== requestedKey),
    )
    .map((owner) => owner.id);
  if (!ids.length) return [];
  const locked = await getDb(db).execute<{ id: RunId }>(sql`
    SELECT r.id FROM "Run" r WHERE r.id::text=ANY(${textArrayParam(ids)})
      AND r.status=${runStatus.enum.running} AND ${notDeleted("r")} AND r."retiredAt" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "Run" next WHERE next."predecessorRunId"=r.id
        AND ${notDeleted("next")})
    ORDER BY r.id FOR UPDATE SKIP LOCKED`);
  const sleeping = await getDb(db).execute<{
    key: RunId;
    until: string;
    reason: keyof typeof slotYieldLabels;
  }>(sql`
    SELECT p.key, to_char(greatest(${passEligibleAt(pass)}, pending.at), 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS until,
      CASE WHEN pending.at >= ${passEligibleAt(pass)} THEN ${slotYieldCause.classification}::text
        WHEN ${passEligibleAt(pass)} > p."availableAt" THEN ${slotYieldCause.quiet_hours}::text
        ELSE ${slotYieldCause.retry}::text END AS reason
    FROM "Pass" p JOIN "Run" r ON p.key=r.id::text
    LEFT JOIN LATERAL (
      SELECT min(${askEligibleAt(sql`a`)}) AS at
      FROM "AskScope" s JOIN "Ask" a ON a.id=s."askId"
      WHERE s."runId"=r.id AND s."cancelledAt" IS NULL
        AND a."cancelledAt" IS NULL AND a.state=${askState.enum.queued} AND a.attempts<a."maxAttempts"
        AND p."waitCause" IN (${kernelWaitCause.enum.provider_capacity}, ${kernelWaitCause.enum.in_flight})
    ) pending ON true
    WHERE p.name=${RUN_EXECUTE_PASS} AND p.key=ANY(${textArrayParam(locked.rows.map(({ id }) => id))})
      AND p.cursor->>'generation'=r.progress->>'attempt' AND p.cursor->>'purpose'=r.purpose
      AND p."doneAt" IS NULL AND p."cancelledAt" IS NULL AND p.attempts<p."maxAttempts"
      AND p."claimToken" IS NULL AND ${runOwnedPassRoutineSql(pass)}
      AND p."waitCause" IS DISTINCT FROM ${kernelWaitCause.enum.rate_limit}
      AND greatest(${passEligibleAt(pass)}, pending.at) > ${clock} + ${slotWait}
      AND isfinite(greatest(${passEligibleAt(pass)}, pending.at))
    ORDER BY p.key FOR UPDATE OF p SKIP LOCKED`);
  const deadlines = new Map(sleeping.rows.map((wait) => [wait.key, wait]));
  const skipped = new Set<RunId>();
  const candidates = owners
    .filter((owner) => deadlines.has(owner.id))
    .sort(
      (left, right) =>
        Number(scopesConflict(scopeOf(right), input.scope)) -
          Number(scopesConflict(scopeOf(left), input.scope)) ||
        compareAdmissionOrder(ownerOrder(right), ownerOrder(left)),
    );
  for (const owner of candidates) {
    skipped.add(owner.id);
    if (
      admissionDecision(
        owners.filter(({ id }) => !skipped.has(id)),
        input,
      ) !== "available"
    )
      continue;
    const front = lineFront(owners, undefined, new Date());
    for (const id of skipped) {
      const wait = deadlines.get(id);
      if (
        !wait ||
        !(await requeueMailDiscoverySlot(db, id, { ...wait, front }))
      )
        throw new Error("Mail discovery slot changed before yield");
      // Preserve a classification Ask's later wake even when the Run used a
      // shorter polling deadline. The Ask's normal answer wake can supersede it.
      await getDb(db).execute(sql`
        UPDATE "Pass" SET "availableAt"=greatest("availableAt", ${wait.until}::timestamp)
        WHERE name=${RUN_EXECUTE_PASS} AND key=${id}`);
    }
    return [...skipped];
  }
  return [];
}

const slotYieldCause = mailboxDiscoveryProgress.shape.slotYield.unwrap().enum;
const slotYieldLabels = {
  quiet_hours: "Waiting for quiet hours to end",
  classification: "Waiting for mail classification answers",
  retry: "Waiting for the next mail discovery retry",
};

/** Keep the current generation, committed page, and its position within the page. */
export async function requeueMailDiscoverySlot(
  db: Database,
  id: RunId,
  sleep?: {
    reason: keyof typeof slotYieldLabels;
    until: string;
    front: string;
  },
) {
  const successor = alias(run, "mail_yield_successor");
  const [queued] = await getDb(db)
    .update(run)
    .set({
      status: "paused",
      failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
      dispatchError: sleep
        ? `${slotYieldLabels[sleep.reason]} (next eligible ${new Date(sleep.until).toISOString()})`
        : "Mail discovery is queued for shared search capacity",
      progress: sql`(${run.progress} - 'admissionRecovery' - 'slotYield') ||
        jsonb_build_object('admissionRequestedAt', ${
          sleep
            ? sql`coalesce(${run.progress}->>'admissionRequestedAt', ${sleep.front})`
            : sql`${new Date().toISOString()}::text`
        })
        ${sleep ? sql`|| jsonb_build_object('slotYield', ${sleep.reason}::text)` : sql``}`,
    })
    .where(
      and(
        eq(run.id, id),
        eq(run.status, "running"),
        notExists(
          getDb(db)
            .select({ id: successor.id })
            .from(successor)
            .where(
              and(eq(successor.predecessorRunId, id), notDeleted(successor)),
            ),
        ),
      ),
    )
    .returning({ id: run.id });
  return queued;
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

const scopesConflict = (
  left: MailboxDiscoveryScope,
  right: MailboxDiscoveryScope,
) =>
  left.kind === "mailbox" || right.kind === "mailbox" || left.key === right.key;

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
  // A fresh request or an active owner at a page boundary joins the end of its tier.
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
  // A parked owner reserves its cursor. Work queued behind that cursor waits
  // outside admission priority so unrelated work can use the free slots.
  const queueOwners = readyQueueOwners(owners);
  const queued = queueOwners.filter((owner) => owner.id !== input.runId);
  if (active.some((owner) => broadScope(scopeOf(owner)))) return "broad_busy";
  if (
    active.length >= MAIL_DISCOVERY_CAPACITY ||
    active.some((owner) => scopeOf(owner).kind === "mailbox")
  )
    return "capacity";
  if (active.some((owner) => scopesConflict(scopeOf(owner), input.scope)))
    return "scope_busy";
  const order = requestOrder(owners, input);
  const precedesCandidate = (owner: MailDiscoveryOwner) =>
    compareAdmissionOrder(ownerOrder(owner), order) < 0;
  const older = queued.filter(precedesCandidate);
  // An exclusive waiter drains existing owners instead of losing every vacancy
  // to a fresh continuation. Query recovery reserves one otherwise free lane.
  if (older.some((owner) => scopeOf(owner).kind === "mailbox"))
    return "capacity";
  if (older.some((owner) => scopesConflict(scopeOf(owner), input.scope)))
    return "scope_busy";
  const recoveryCapacity =
    active.filter((owner) => owner.progress?.admissionClass === "recovery")
      .length <
    MAIL_DISCOVERY_CAPACITY - 1;
  if (input.recovery && input.scope.kind === "query" && !recoveryCapacity)
    return "capacity";
  // Older yielded work also owns a vacancy; fresh continuations cannot strand
  // its frozen page. A blocked recovery cannot reserve that vacancy away.
  const eligibleWaiters = queued.filter(
    (owner) =>
      scopeOf(owner).kind === "query" &&
      (owner.progress?.admissionClass !== "recovery" || recoveryCapacity) &&
      precedesCandidate(owner) &&
      !active.some((current) =>
        scopesConflict(scopeOf(current), scopeOf(owner)),
      ) &&
      !queueOwners.some(
        (prior) =>
          compareAdmissionOrder(ownerOrder(prior), ownerOrder(owner)) < 0 &&
          scopesConflict(scopeOf(prior), scopeOf(owner)),
      ),
  );
  // An existing owner leaves one lane for that work. A new search leaves one
  // for every such waiter: a search holds its lane across its pages, so a
  // lane taken ahead of a waiter stays taken until the search completes.
  const reserved = input.runId ? 1 : eligibleWaiters.length;
  return input.recovery ||
    !eligibleWaiters.length ||
    active.length + reserved < MAIL_DISCOVERY_CAPACITY
    ? "available"
    : "capacity";
}

/**
 * The waiters a vacancy or a slot yielded by a sleeping owner can admit now.
 * Each waiter is
 * judged by the decision its own resume makes, against owners in which every
 * earlier pick already runs, so release follows priority and fairness and
 * never makes more waiters due than the freed slots admit. Quiet-hours
 * waiters released by a broad vacancy still have their normal quiet-hours gate. Call only
 * while holding this mailbox's admission lock, after the releasing Run's
 * status write, either committed or earlier in the same transaction.
 */
export async function mailDiscoveryWaitersToRelease(
  db: Database,
  input: { ledgerPartyId: string; mailboxId: string; except?: RunId },
): Promise<RunId[]> {
  let owners = await readMailDiscoveryOwners(db, input);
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
  for (const waiter of waiters) {
    const scope = scopeOf(waiter);
    const recovery = waiter.progress?.admissionClass !== "automatic";
    const request = { scope, runId: waiter.id, recovery };
    const decision = admissionDecision(owners, request);
    if (decision === "capacity" || decision === "scope_busy") {
      const victims = await yieldSleepingOwners(db, owners, request);
      if (!victims.length) continue;
      owners = owners.map((owner) =>
        victims.includes(owner.id)
          ? { ...owner, status: "paused", admissionReady: false }
          : owner,
      );
    } else if (decision !== "available") continue;
    released.push(waiter.id);
    owners = owners.map((owner) =>
      owner.id === waiter.id
        ? {
            ...owner,
            status: "running",
            failureCode: null,
            progress: owner.progress && {
              ...owner.progress,
              discoveryScope: scope,
              admissionClass: recovery ? "recovery" : "automatic",
            },
          }
        : owner,
    );
  }
  // The broad-slot wait has no timer. After the broad owner leaves, re-arm
  // sleepers so the Pass's ordinary quiet-hours gate can wake them in daylight.
  if (
    !owners.some(
      (owner) => owner.status === "running" && broadScope(scopeOf(owner)),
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
  return lineFront(await readMailDiscoveryOwners(db, input), input.runId, now);
}

function lineFront(
  owners: MailDiscoveryOwner[],
  except: RunId | undefined,
  now: Date,
) {
  const earliest = owners
    .filter((owner) => owner.id !== except && owner.status !== "running")
    .map((owner) => owner.progress?.admissionRequestedAt)
    .filter((at): at is string => Boolean(at))
    .sort()[0];
  return earliest && Date.parse(earliest) <= now.getTime()
    ? new Date(Date.parse(earliest) - 1).toISOString()
    : now.toISOString();
}

/** A parked partial query must retain its own position against later demand. */
export async function mailDiscoveryShouldYield(
  db: Database,
  input: {
    ledgerPartyId: string;
    mailboxId: string;
    runId: RunId;
    controlled: boolean;
    progress: MailboxDiscoveryProgress;
  },
): Promise<boolean> {
  const { page, discoveryScope: scope } = input.progress;
  if (input.controlled || !scope) return false;
  // History event coverage is atomic over a whole provider page.
  if (page && (scope.kind === "mailbox" || page.scopedKey !== scope.key))
    return false;
  const owners = await readMailDiscoveryOwners(db, input);
  if (page && scope.kind === "query") {
    if (
      owners.some(
        (owner) =>
          owner.id !== input.runId &&
          owner.status !== "running" &&
          (owner.failureCode === RUN_ASK_OUTCOME_WAIT
            ? parkedAskOwnsScope(owner, scope)
            : owner.progress?.discoveryScope?.kind === "query"
              ? owner.progress.discoveryScope.key === scope.key
              : !owner.historyOnly),
      )
    )
      return false;
  }
  // A frozen page yields only to new mail and to recovering or member work.
  // An automatic search waiting its turn takes the lane at the page boundary,
  // so searches sharing the lanes trade places once a page, never once a batch.
  const contenders = page
    ? owners.filter(
        (owner) =>
          owner.id === input.runId ||
          owner.status === "running" ||
          owner.failureCode === RUN_ASK_OUTCOME_WAIT ||
          owner.progress?.discoveryScope?.kind !== "query" ||
          owner.memberRequested ||
          owner.progress.admissionClass === "recovery",
      )
    : owners;
  return (
    admissionDecision(contenders, {
      runId: input.runId,
      scope,
      recovery: input.progress.admissionClass === "recovery",
    }) !== "available"
  );
}
