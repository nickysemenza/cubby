import { ledgerPartyId, type RunId } from "@cubby/schemas/identifiers";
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
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import { run } from "~/server/db/retained-tables";
import {
  runHasLivePass,
  runPassMemberRequestedSql,
} from "~/server/domains/run/repo/run-execution";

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
      status: run.status,
      failureCode: run.failureCode,
      controlled: sql<boolean>`${run.input}->'controlled' IS NOT NULL`,
      memberRequested: runPassMemberRequestedSql(sql`${run.id}::text`),
      live: sql<boolean>`(${notDeleted(run)} AND ${run.retiredAt} IS NULL AND ${runHasLivePass(execution)})`,
      hasFrozenPage: sql<boolean>`${run.progress}->${mailboxDiscoveryProgress.keyof().enum.page} IS NOT NULL`,
      pageScopedKey: sql<
        string | null
      >`${run.progress}->${mailboxDiscoveryProgress.keyof().enum.page}->>'scopedKey'`,
      // Frozen pages contain full coverage; admission needs only these fields.
      progress: sql<unknown>`jsonb_strip_nulls(jsonb_build_object(
        'attempt', ${run.progress}->'attempt', 'phase', ${run.progress}->'phase',
        'discoveryScope', ${run.progress}->'discoveryScope',
        'admissionClass', ${run.progress}->'admissionClass',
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
  return rows.flatMap(({ mailboxId, ...owner }) => {
    if (mailboxId !== input.mailboxId) return [];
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
};
type AdmissionDecision =
  | "available"
  | "scope_busy"
  | "capacity"
  | typeof RUN_ASK_OUTCOME_WAIT;

/** Call only while holding this mailbox's admission lock in the same transaction. */
export async function mailDiscoveryAdmission(
  db: Database,
  input: AdmissionRequest & { ledgerPartyId: string; mailboxId: string },
): Promise<AdmissionDecision> {
  return admissionDecision(await readMailDiscoveryOwners(db, input), input);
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
  const queueOwners = owners.filter(
    (owner) =>
      owner.status !== "running" &&
      owner.failureCode !== RUN_ASK_OUTCOME_WAIT &&
      !owners.some((parked) => parkedAskOwnsScope(parked, scopeOf(owner))),
  );
  const queued = queueOwners.filter((owner) => owner.id !== input.runId);
  const conflicts = (
    left: MailboxDiscoveryScope,
    right: MailboxDiscoveryScope,
  ) =>
    left.kind === "mailbox" ||
    right.kind === "mailbox" ||
    left.key === right.key;
  if (
    active.length >= MAIL_DISCOVERY_CAPACITY ||
    active.some((owner) => scopeOf(owner).kind === "mailbox")
  )
    return "capacity";
  if (active.some((owner) => conflicts(scopeOf(owner), input.scope)))
    return "scope_busy";
  const candidate = owners.find((owner) => owner.id === input.runId);
  // A fresh request or an active owner at a page boundary joins the end of its tier.
  const order = {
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
  const precedesCandidate = (owner: MailDiscoveryOwner) =>
    compareAdmissionOrder(ownerOrder(owner), order) < 0;
  const older = queued.filter(precedesCandidate);
  // An exclusive waiter drains existing owners instead of losing every vacancy
  // to a fresh continuation. Query recovery reserves one otherwise free lane.
  if (older.some((owner) => scopeOf(owner).kind === "mailbox"))
    return "capacity";
  if (older.some((owner) => conflicts(scopeOf(owner), input.scope)))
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
      !active.some((current) => conflicts(scopeOf(current), scopeOf(owner))) &&
      !queueOwners.some(
        (prior) =>
          compareAdmissionOrder(ownerOrder(prior), ownerOrder(owner)) < 0 &&
          conflicts(scopeOf(prior), scopeOf(owner)),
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
 * The admission waiters a freed slot admits now, in queue order. Each is
 * judged by the decision its own resume makes, against owners in which every
 * earlier pick already runs, so release follows priority and fairness and
 * never brings forward more waiters than the freed slots admit. Call only
 * while holding this mailbox's admission lock, after the releasing Run's
 * status write, either committed or earlier in the same transaction.
 */
export async function mailDiscoveryWaitersToRelease(
  db: Database,
  input: { ledgerPartyId: string; mailboxId: string; except?: RunId },
): Promise<RunId[]> {
  let owners = await readMailDiscoveryOwners(db, input);
  const observedAt = new Date().toISOString();
  const waiters = owners
    .filter(
      (owner) =>
        owner.id !== input.except &&
        owner.status === "paused" &&
        owner.failureCode === MAIL_DISCOVERY_ADMISSION_WAIT &&
        (owner.progress?.databaseRetry?.until ?? "") <= observedAt,
    )
    .sort((left, right) =>
      compareAdmissionOrder(ownerOrder(left), ownerOrder(right)),
    );
  const released: RunId[] = [];
  for (const waiter of waiters) {
    const scope = scopeOf(waiter);
    const recovery = waiter.progress?.admissionClass !== "automatic";
    if (
      admissionDecision(owners, { scope, runId: waiter.id, recovery }) !==
      "available"
    )
      continue;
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
  const earliest = (await readMailDiscoveryOwners(db, input))
    .filter((owner) => owner.id !== input.runId && owner.status !== "running")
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
