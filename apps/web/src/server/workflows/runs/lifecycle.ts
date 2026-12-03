import { runEntityId, type RunId } from "@cubby/schemas/identifiers";
import { askState } from "@cubby/schemas/kernel/machinery";
import {
  mailboxDiscoveryInput,
  mailboxDiscoveryProgress,
  MAIL_DISCOVERY_ADMISSION_WAIT,
  MAIL_DISCOVERY_CONNECTION_FAILED,
} from "@cubby/schemas/mailbox-research";
import {
  RUN_ASK_OUTCOME_WAIT,
  type ExecutedRunPurpose,
  type RunPurpose,
} from "@cubby/schemas/run-fields";
import { runStepState } from "@cubby/schemas/run-step";
import { createLogger } from "@cubby/worker-tracing";
import { and, not, or, eq, getTableColumns, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import {
  describeErrorCauses,
  scrubErrorMessage,
} from "~/lib/error-diagnostics";
import type { UnparsedError } from "~/lib/error-utils";
import { nextMailCheck } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { related, outer } from "~/server/db/helpers/related";
import { repositoryAfterCommit } from "~/server/db/repository-access.boundary";
import { run as runTable } from "~/server/db/retained-tables";
import {
  lockMailDiscoveryRunAdmission,
  mailDiscoveryAdmission,
  mailDiscoveryShouldYield,
  retainedMailDiscoveryScope,
} from "~/server/domains/purchase-import/repo/gmail/discovery-admission";
import {
  releaseMailDiscoveryAdmission,
  queueMailAdmissionRelease,
} from "~/server/domains/purchase-import/repo/gmail/mail-admission-release";
import { loadGmailCursor } from "~/server/domains/purchase-import/repo/gmail/persistence";
import { rebaseMailboxPage } from "~/server/domains/purchase-import/repo/gmail/sync";
import { listMemberMailboxes } from "~/server/domains/purchase-import/repo/gmail/targets";
import {
  readRunPass,
  RUN_EXECUTE_PASS,
  runPassMemberRequested,
  type PassRunPurpose,
} from "~/server/domains/run/repo/run-execution";
import { recordRunProgress as recordProgress } from "~/server/domains/run/repo/run-progress";
import { createAppError } from "~/server/errors/app-error";
import {
  findPgError,
  isTransientConnectionError,
} from "~/server/errors/db-errors";
import { reportServerError } from "~/server/errors/report-error";
import { classifyWorkFailure, stopsPage } from "~/server/kernel/failure";
import type { PassPageTransaction } from "~/server/kernel/pass";
import { backoffMs, PASS_MEMBER_KEY } from "~/server/kernel/pass-timing";
import {
  WorkDeferredError,
  WorkSupersededError,
} from "~/server/kernel/work-errors";
import {
  assertWorkflowEffect,
  currentRunExecution,
} from "~/server/workflows/runs/execution";

import { type WorkflowRunParams } from "./contract";

const log = createLogger("workflow");
const MAIL_DISCOVERY_CONNECTION_FAILURE_LIMIT = 6;

/** A live mailbox owner releases waiters directly. Repeated capacity denials back off with jitter. */
const mailAdmissionRecoveryAt = (checks = 1): Date =>
  new Date(
    Date.now() +
      ([5, 15, 30, 60][Math.max(0, checks - 1)] ?? 60) *
        60_000 *
        (0.9 + Math.random() * 0.2),
  );

/**
 * Announce the vacancy a transition of this Run out of `running` leaves, once
 * the caller's transaction commits (the outermost one when nested; nothing on
 * rollback), in a transaction of its own: admission lock, waiters, their
 * Passes. A transition under the household gate cannot take the admission
 * lock itself. A failed fast announcement is reported, never thrown into
 * the caller; the committed release Pass retries it.
 */
export async function announceMailDiscoveryVacancy(
  db: Database,
  runId: RunId,
  transaction?: PassPageTransaction,
): Promise<void> {
  // Persist before the transition commits. Abrupt termination or a failed
  // fast announcement leaves a claimable retry in the existing kernel.
  const [owner] = await getDb(db)
    .select({ purpose: runTable.purpose })
    .from(runTable)
    .where(eq(runTable.id, runId));
  if (owner?.purpose !== "mail_discovery") return;
  await queueMailAdmissionRelease(db, runId);
  await repositoryAfterCommit(db, async (committed) => {
    const runTransaction: PassPageTransaction =
      transaction ?? ((work) => withTransactionDatabase(committed, work));
    try {
      await runTransaction(async (tx) => {
        const mailbox = await lockMailDiscoveryRunAdmission(tx, runId);
        if (mailbox) await releaseMailDiscoveryAdmission(tx, mailbox);
      });
    } catch (error) {
      log.warn("Mail discovery vacancy announcement failed", {
        runId,
        error: String(error),
      });
      reportServerError(error, { operation: "mail_discovery.vacancy" });
    }
  });
}

export const runFailureText = (
  error: Error | string,
  sentryEventId?: string,
) => {
  const causes = describeErrorCauses(error).causes;
  const status = causes.find((cause) => cause.status)?.status;
  const first = causes[0]?.message ?? scrubErrorMessage(String(error));
  const summary = first.split("\n", 1)[0]?.slice(0, 600) ?? "Operation failed";
  const labelled =
    status && !summary.includes(`HTTP ${status}`)
      ? `HTTP ${status}: ${summary}`
      : summary;
  const coded = causes.find(
    (cause) => cause.code && !labelled.includes(cause.code),
  );
  const headline = coded
    ? `${labelled} · ${coded.code}: ${coded.message.slice(0, 120)}`
    : labelled;
  const details = causes
    .map((cause) => cause.message)
    .filter((message) => message && message !== summary);
  return [
    headline,
    ...new Set(details),
    ...(sentryEventId ? [`Sentry event: ${sentryEventId}`] : []),
  ].join("\n");
};

export const recordRunProgress = (
  db: Database,
  runId: RunId,
  phase: string,
  detail: string,
  stamp: { attempt: number; sequence: number },
) =>
  recordProgress(db, {
    runId,
    eventId: crypto.randomUUID(),
    generation: `job:${currentRunExecution()?.generation ?? stamp.attempt}`,
    sequence: stamp.sequence,
    phase,
    detail,
  });

export class MailDiscoveryBackpressureError extends WorkDeferredError {
  constructor(
    readonly connectionLost: boolean,
    cause: UnparsedError,
  ) {
    super(
      "Mail discovery is waiting for shared database or search capacity",
      new Date(Date.now() + 15_000),
      "provider_capacity",
    );
    this.cause = cause;
  }
}

/** An aborted Mail snapshot waits on its Run Pass. */
export function mailDiscoveryBackpressure(
  error: UnparsedError,
): Error | undefined {
  if (error instanceof MailDiscoveryBackpressureError) return error;
  // A wrapped database cause cannot turn cancellation or lease loss into demand.
  if (stopsPage(classifyWorkFailure(error))) return undefined;
  const execution = currentRunExecution();
  const pg = findPgError(error);
  const admissionConflict =
    pg?.code === "23505" && pg.constraint === "Run_one_active_mail_discovery";
  const databaseContention = ["40001", "40P01", "55P03", "53300"].includes(
    pg?.code ?? "",
  );
  const connectionLost =
    !!execution &&
    isTransientConnectionError(error, { allowBareSocketErrors: false });
  if (!admissionConflict && !databaseContention && !connectionLost)
    return undefined;
  log.warn("Mail discovery database capacity wait", {
    failureClass: pg?.code ?? "connection",
  });
  const deferred = new MailDiscoveryBackpressureError(connectionLost, error);
  return execution
    ? deferred
    : createAppError("RUN_CONTROL_REFUSED", deferred.message, error);
}

type LaunchWorkflowRunInput = {
  runId: RunId;
  purpose: ExecutedRunPurpose;
  automatic?: boolean;
  /** A member's run control: an automatic Run's Pass runs now, during quiet hours. */
  memberRequested?: boolean;
};

function launchWaitsOnAsk(
  owner: Pick<typeof runTable.$inferSelect, "status" | "failureCode">,
  automatic: boolean | undefined,
): boolean {
  if (owner.status !== "paused" || owner.failureCode !== RUN_ASK_OUTCOME_WAIT)
    return false;
  if (!automatic)
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "Settle the request with an unknown outcome in the Run's machinery",
    );
  return true;
}
type LaunchedWorkflowRun = { attempt: number; instanceId: string };

export async function launchWorkflowRun(
  db: Database,
  input: LaunchWorkflowRunInput & { automatic: true },
): Promise<LaunchedWorkflowRun | null>;
export async function launchWorkflowRun(
  db: Database,
  input: LaunchWorkflowRunInput & { automatic?: false },
): Promise<LaunchedWorkflowRun>;
/**
 * Run is provenance/history. Its kernel Pass owns execution, retry, pause and cancellation.
 */
export async function launchWorkflowRun(
  db: Database,
  input: LaunchWorkflowRunInput,
): Promise<LaunchedWorkflowRun | null> {
  if (input.purpose !== "mail_discovery")
    return launchPassRun(db, { ...input, purpose: input.purpose }).catch(
      (error: unknown) => {
        throw activeSlotRefusal(input, error) ?? error;
      },
    );
  return withTransactionDatabase(db, async (tx) => {
    const mailbox = await lockMailDiscoveryRunAdmission(tx, input.runId);
    const [owner] = await getDb(tx)
      .select()
      .from(runTable)
      .where(eq(runTable.id, input.runId))
      .for("update");
    if (!owner) throw new Error("Run no longer exists");
    if (launchWaitsOnAsk(owner, input.automatic)) return null;
    if (
      input.automatic &&
      owner.purpose === "mail_discovery" &&
      owner.status !== "running" &&
      !(
        owner.status === "paused" &&
        owner.failureCode === MAIL_DISCOVERY_ADMISSION_WAIT
      )
    )
      return null;
    if (
      mailbox &&
      (owner.ledgerPartyId !== mailbox.ledgerPartyId ||
        mailboxDiscoveryInput.parse(owner.input).mailboxId !==
          mailbox.mailboxId)
    )
      throw new Error("Mail discovery admission identity changed");
    const scope = mailbox ? retainedMailDiscoveryScope(owner) : undefined;
    const admissionClass = mailboxDiscoveryProgress.safeParse(owner.progress)
      .data?.admissionClass;
    const recovery =
      mailbox &&
      (owner.status === "running" ||
        owner.failureCode === MAIL_DISCOVERY_ADMISSION_WAIT)
        ? admissionClass === "recovery"
        : !input.automatic;
    const admitted =
      !mailbox ||
      !scope ||
      owner.status === "running" ||
      (await mailDiscoveryAdmission(tx, {
        ...mailbox,
        scope,
        runId: owner.id,
        recovery,
      })) === "available";
    const admissionProgress = scope
      ? {
          discoveryScope: scope,
          admissionClass: recovery ? "recovery" : "automatic",
          ...(!admitted
            ? {
                admissionRequestedAt:
                  mailboxDiscoveryProgress.parse(owner.progress)
                    .admissionRequestedAt ?? new Date().toISOString(),
              }
            : {}),
        }
      : {};
    if (
      input.automatic &&
      ["completed", "failed", "cancelled"].includes(owner.status)
    )
      return null;
    const pass = await readRunPass(tx, input.runId);
    const live = pass && ["due", "waiting", "working"].includes(pass.state);
    if (input.automatic && pass && !live) return null;
    if (owner.status === "completed" && !(await runOwesWork(tx, input.runId))) {
      if (input.automatic) return null;
      throw new Error("Completed Run cannot be relaunched; create a new Run");
    }
    const generation = live
      ? (pass.generation ?? 1)
      : (progressAttempt.safeParse(owner.progress).data?.attempt ?? 0) + 1;
    const { startRunPass } = await import("./run-pass");
    // An inherited member request also promotes a Pass that is already live.
    if (!input.automatic || !live || input.memberRequested)
      await startRunPass(tx, {
        runId: input.runId,
        purpose: input.purpose,
        generation,
        restart: Boolean(pass && !live),
        memberRequested: input.memberRequested,
      });
    await getDb(tx)
      .update(runTable)
      .set({
        status: admitted ? "running" : "paused",
        endedAt: null,
        failureCode: admitted ? null : MAIL_DISCOVERY_ADMISSION_WAIT,
        dispatchError: admitted
          ? null
          : "Mail discovery is queued for shared search capacity",
        progress: sql`(coalesce(${runTable.progress}, '{}'::jsonb) - 'fundingReleasedAt' - 'admissionRequestedAt' ${admitted || input.memberRequested || !input.automatic ? sql`- 'admissionRecovery'` : sql``} ${input.memberRequested || !input.automatic ? sql`- 'databaseRetry' - 'connectionRelaunches'` : sql``}) || ${JSON.stringify(admissionProgress)}::jsonb || jsonb_build_object('attempt', ${generation}::int)`,
      })
      .where(eq(runTable.id, input.runId));
    if (!input.automatic) await reviveRunAsks(tx, input.runId);
    return {
      attempt: generation,
      instanceId: `${RUN_EXECUTE_PASS}:${input.runId}`,
    };
  }).catch((error: unknown) => {
    if (input.purpose === "mail_discovery") {
      const deferred = mailDiscoveryBackpressure(error);
      if (deferred) throw deferred;
    }
    throw activeSlotRefusal(input, error) ?? error;
  });
}

function activeSlotRefusal(input: LaunchWorkflowRunInput, error: unknown) {
  const pg = findPgError(error);
  return !input.automatic &&
    pg?.code === "23505" &&
    pg.constraint?.startsWith("Run_one_active_")
    ? createAppError(
        "RUN_CONTROL_REFUSED",
        "Another active Run owns this admission slot; retry after it finishes",
        error,
      )
    : null;
}

const progressAttempt = z.object({ attempt: z.number().int().nonnegative() });

/** Whether a finished Run still owes queued steps or AI work a relaunch would run. */
async function runOwesWork(tx: Database, runId: RunId) {
  const pending = await getDb(tx).execute<{ pending: boolean }>(sql`SELECT (
    EXISTS (SELECT 1 FROM "Ask" a JOIN "AskScope" s ON s."askId"=a.id
      WHERE s."runId"=${runId}::uuid AND s."cancelledAt" IS NULL AND a.state=${askState.enum.queued})
    OR EXISTS (SELECT 1 FROM "RunStep" s WHERE s."runId"=${runId}::uuid AND s.state=${runStepState.enum.queued})
  ) AS pending`);
  return pending.rows[0]?.pending ?? false;
}

/** Items parked while a Run was stopped return when a member relaunches it. */
async function reviveRunAsks(tx: Database, runId: RunId) {
  await (
    await import("~/server/kernel/api")
  ).retryRunAsks(tx, runId, {
    wake: true,
  });
}

/**
 * Launch, resume or retry a step-ledger or AI-work Run through its Pass. A
 * live Pass keeps its generation and transient backoff. A finished, cancelled
 * or exhausted one restarts at the next generation. Automatic launches never
 * revive a stopped Pass or a finished Run.
 */
async function launchPassRun(
  db: Database,
  input: LaunchWorkflowRunInput & { purpose: PassRunPurpose },
): Promise<LaunchedWorkflowRun | null> {
  return withTransactionDatabase(db, async (tx) => {
    const [owner] = await getDb(tx)
      .select()
      .from(runTable)
      .where(eq(runTable.id, input.runId))
      .for("update");
    if (!owner) throw new Error("Run no longer exists");
    if (launchWaitsOnAsk(owner, input.automatic)) return null;
    if (
      input.automatic &&
      ["completed", "failed", "cancelled"].includes(owner.status)
    )
      return null;
    const pass = await readRunPass(tx, input.runId);
    const live =
      pass !== null &&
      (pass.state === "due" ||
        pass.state === "waiting" ||
        pass.state === "working");
    if (input.automatic && pass) {
      if (!live) return null;
      return {
        attempt: pass.generation ?? 1,
        instanceId: `${RUN_EXECUTE_PASS}:${input.runId}`,
      };
    }
    if (owner.status === "completed") {
      if (input.automatic) return null;
      if (!(await runOwesWork(tx, input.runId)))
        throw new Error("Completed Run cannot be relaunched; create a new Run");
    }
    const attempt =
      progressAttempt.safeParse(owner.progress).data?.attempt ?? 0;
    const generation =
      live && pass.generation !== null ? pass.generation : attempt + 1;
    const { startRunPass } = await import("./run-pass");
    await startRunPass(tx, {
      runId: input.runId,
      purpose: input.purpose,
      generation,
      restart: pass !== null && !live,
      memberRequested: input.memberRequested,
    });
    await getDb(tx)
      .update(runTable)
      .set({
        status: "running",
        endedAt: null,
        failureCode: null,
        dispatchError: null,
        progress: sql`(coalesce(${runTable.progress}, '{}'::jsonb) - 'fundingReleasedAt' - 'admissionRequestedAt') || jsonb_build_object('attempt', ${generation}::int)`,
      })
      .where(eq(runTable.id, input.runId));
    if (!input.automatic) await reviveRunAsks(tx, input.runId);
    return {
      attempt: generation,
      instanceId: `${RUN_EXECUTE_PASS}:${input.runId}`,
    };
  });
}

function currentRunClaim(params: WorkflowRunParams) {
  const current = currentRunExecution();
  if (!current || current.runId !== params.runId)
    throw new Error("Background Run execution requires its Run's claim");
  return current.generation === params.attempt ? current : null;
}

export const mailConnectionRecoveryAt = (endedAt: Date, failures = 1) =>
  new Date(
    endedAt.getTime() +
      Math.min(96, 2 ** Math.max(0, failures - 1)) * 15 * 60_000,
  );

/** Revive a frozen checkpoint as an ordinary admission waiter. */
export async function relaunchMailDiscovery(
  tx: Database,
  runId: RunId,
  attempt: number,
  fence: (tx: Database) => Promise<void>,
) {
  const mailbox = await lockMailDiscoveryRunAdmission(tx, runId);
  if (!mailbox) return;
  const successor = related(runTable, (next) =>
    eq(next.predecessorRunId, outer(runTable.id)),
  ).exists();
  const [owner] = await getDb(tx)
    .select()
    .from(runTable)
    .where(
      and(
        eq(runTable.id, runId),
        eq(runTable.status, "failed"),
        eq(runTable.trigger, "scheduled"),
        eq(runTable.failureCode, MAIL_DISCOVERY_CONNECTION_FAILED),
        sql`${runTable.progress}->>'attempt' = ${String(attempt)}`,
        isNull(runTable.deletedAt),
        isNull(runTable.retiredAt),
        not(successor),
      ),
    )
    .for("update");
  if (!owner) return;
  const progress = mailboxDiscoveryProgress.parse(owner.progress);
  const frozen = mailboxDiscoveryInput.parse(owner.input);
  if (
    frozen.controlled ||
    !(await listMemberMailboxes(tx)).some(
      (member) =>
        member.ledgerPartyId === mailbox.ledgerPartyId &&
        member.userId === owner.actorUserId &&
        member.mailboxId === mailbox.mailboxId,
    )
  )
    return;
  const scope = retainedMailDiscoveryScope(owner);
  const { coverage } = await loadGmailCursor(tx, mailbox);
  if (
    scope.kind === "query" &&
    !coverage?.scoped.some(
      (current) =>
        !current.completed &&
        current.key === scope.key &&
        frozen.scopedQueries.some(
          (query) => query.key === current.key && query.query === current.query,
        ),
    )
  )
    return;
  if (
    scope.kind === "mailbox" &&
    scope.mode === "broad" &&
    coverage?.broad.completed
  )
    return;
  const rebased =
    progress.page &&
    coverage &&
    rebaseMailboxPage({
      page: progress.page,
      coverage,
      restoreScopedQuery: false,
    });
  if (!rebased || (progress.page?.scopedKey && !rebased.scopedKey))
    delete progress.page;
  delete progress.databaseRetry;
  delete progress.admissionRecovery;
  const generation = attempt + 1;
  await getDb(tx)
    .update(runTable)
    .set({
      status: "paused",
      endedAt: null,
      failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
      dispatchError:
        "Recovered mail discovery is queued for shared search capacity",
      progress: {
        ...progress,
        phase: progress.page ? "fetching" : "listing",
        attempt: generation,
        discoveryScope: scope,
        admissionRequestedAt: new Date().toISOString(),
        connectionRelaunches: progress.connectionRelaunches ?? 1,
      },
    })
    .where(eq(runTable.id, runId));
  const { cancelRunAsks } = await import("~/server/kernel/api");
  await cancelRunAsks(tx, runId);
  const { startRunPass } = await import("./run-pass");
  await startRunPass(tx, {
    runId,
    purpose: "mail_discovery",
    generation,
    restart: true,
  });
  await fence(tx);
}

/**
 * Yield only before new domain work, never while a provider request is in
 * flight. Returns when the yielded Run next checks admission, or null when it
 * keeps running.
 */
export async function yieldClaimedMailDiscovery(
  db: Database,
  params: WorkflowRunParams,
): Promise<Date | null> {
  if (!currentRunClaim(params)) return null;
  const runId = runEntityId.parse(params.runId);
  return withTransactionDatabase(db, async (tx) => {
    const mailbox = await lockMailDiscoveryRunAdmission(tx, runId);
    if (!mailbox) return null;
    const [owner] = await getDb(tx)
      .select()
      .from(runTable)
      .where(eq(runTable.id, runId))
      .for("update");
    const successor = related(runTable, (next) =>
      eq(next.predecessorRunId, outer(runTable.id)),
    ).exists();
    if (
      !owner ||
      owner.status !== "running" ||
      owner.deletedAt ||
      owner.retiredAt
    )
      return null;
    const input = mailboxDiscoveryInput.parse(owner.input);
    const progress = mailboxDiscoveryProgress.parse(owner.progress);
    if (
      owner.ledgerPartyId !== mailbox.ledgerPartyId ||
      input.mailboxId !== mailbox.mailboxId
    )
      throw new Error("Mail discovery admission identity changed");
    if (
      progress.attempt !== params.attempt ||
      !(await mailDiscoveryShouldYield(tx, {
        ...mailbox,
        runId,
        controlled: Boolean(input.controlled),
        progress,
      }))
    )
      return null;
    const [queued] = await getDb(tx)
      .update(runTable)
      .set({
        status: "paused",
        failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
        dispatchError: "Mail discovery is queued for shared search capacity",
        progress: sql`${runTable.progress} || jsonb_build_object('admissionRequestedAt', ${new Date().toISOString()}::text)`,
      })
      .where(and(eq(runTable.id, runId), not(successor)))
      .returning({ id: runTable.id });
    // A concurrent stop, lease loss or new generation rolls back the yield.
    if (!queued) return null;
    await assertWorkflowEffect(tx);
    // Older waiters own the vacancy; this Run queues behind them.
    await releaseMailDiscoveryAdmission(tx, { ...mailbox, except: runId });
    return mailAdmissionRecoveryAt();
  }).catch((error: unknown) => {
    throw mailDiscoveryBackpressure(error) ?? error;
  });
}

/**
 * A routine discovery page that met database backpressure, such as a write
 * lock timing out, queues its Run behind the mailbox again. Its Pass waits for
 * daytime admission, and a Run left `running` meanwhile would hold the mailbox and
 * strand every discovery queued behind it. A member-requested Run retries in
 * place. The Run checkpoint owns the retry count because a vacancy can replace
 * a Pass's pending wait without advancing the page.
 */
export async function releaseRoutineMailDiscovery(
  db: Database,
  params: WorkflowRunParams,
  wait: MailDiscoveryBackpressureError,
): Promise<Date | "failed" | null> {
  if (!currentRunClaim(params)) return null;
  const runId = runEntityId.parse(params.runId);
  const successor = related(runTable, (next) =>
    eq(next.predecessorRunId, outer(runTable.id)),
  ).exists();
  const eligible = and(
    eq(runTable.id, runId),
    or(
      eq(runTable.status, "running"),
      wait.connectionLost
        ? and(
            eq(runTable.status, "paused"),
            eq(runTable.failureCode, MAIL_DISCOVERY_ADMISSION_WAIT),
          )
        : undefined,
    ),
    isNull(runTable.deletedAt),
    isNull(runTable.retiredAt),
    not(successor),
  );
  const fence = async (tx: Database) => {
    await assertWorkflowEffect(tx);
    // A direct Pass promotion can race the status write.
    if (await runPassMemberRequested(tx, runId))
      throw new WorkSupersededError();
  };
  const outcome = await withTransactionDatabase(db, async (tx) => {
    const mailbox = await lockMailDiscoveryRunAdmission(tx, runId);
    if (!mailbox || (await runPassMemberRequested(tx, runId))) return null;
    const retryField = mailboxDiscoveryProgress.shape.databaseRetry;
    const [owner] = wait.connectionLost
      ? await getDb(tx)
          .select({
            retry: sql<unknown>`${runTable.progress}->'databaseRetry'`,
          })
          .from(runTable)
          .where(eq(runTable.id, runId))
      : [];
    const failures = wait.connectionLost
      ? (retryField.safeParse(owner?.retry).data?.failures ?? 0) + 1
      : 0;
    if (failures >= MAIL_DISCOVERY_CONNECTION_FAILURE_LIMIT) return "exhausted";
    const retryAt = failures
      ? new Date(Date.now() + backoffMs(failures) * (0.8 + Math.random() * 0.4))
      : wait.until;
    const [queued] = await getDb(tx)
      .update(runTable)
      .set({
        status: "paused",
        failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
        dispatchError:
          "Mail discovery is queued again after database backpressure",
        progress: sql`coalesce(${runTable.progress}, '{}'::jsonb) || ${JSON.stringify(
          {
            admissionRequestedAt: new Date().toISOString(),
            ...(failures && {
              databaseRetry: { failures, until: retryAt.toISOString() },
            }),
          },
        )}::jsonb`,
      })
      .where(eligible)
      .returning({ id: runTable.id });
    if (!queued) return null;
    await fence(tx);
    await releaseMailDiscoveryAdmission(tx, { ...mailbox, except: runId });
    return retryAt;
  });
  if (outcome !== "exhausted") return outcome;

  // Terminal writes use the household gate first. The mailbox lock from the
  // admission check is released before this transaction, and the claim is
  // fenced again before the terminal state can commit.
  return withTransactionDatabase(db, async (tx) => {
    const kernel = await import("~/server/kernel/api");
    const write = {
      table: runTable,
      entity: "run",
      ids: [runId],
      columns: ["status", "endedAt", "failureCode"],
    };
    await kernel.lockWrites(tx, write);
    const endedAt = new Date();
    const [failed] = await getDb(tx)
      .update(runTable)
      .set({
        status: "failed",
        endedAt,
        failureCode: MAIL_DISCOVERY_CONNECTION_FAILED,
        dispatchError:
          "Mail discovery repeatedly lost its database connection at the same checkpoint.",
        progress: sql`coalesce(${runTable.progress}, '{}'::jsonb) || jsonb_build_object(
          'phase', ${"failed"}::text, 'connectionRelaunches', coalesce((${runTable.progress}->>'connectionRelaunches')::int, 0) + 1)`,
      })
      .where(eligible)
      .returning({ progress: runTable.progress });
    if (!failed) return null;
    await fence(tx);
    await kernel.emitWrites(tx, write);
    const { scheduleMailConnectionRecovery } =
      await import("~/server/workflows/purchase-discovery-pass");
    await scheduleMailConnectionRecovery(
      tx,
      runId,
      params.attempt,
      mailConnectionRecoveryAt(
        endedAt,
        mailboxDiscoveryProgress.parse(failed.progress).connectionRelaunches,
      ),
    );
    await announceMailDiscoveryVacancy(tx, runId);
    return "failed";
  });
}

/**
 * A recovered or woken Run Pass restores its own Run under its fence. Returns
 * when a mail discovery Run denied admission next checks it, or null.
 */
export async function resumeClaimedWorkflowRun(
  db: Database,
  params: WorkflowRunParams & { purpose: RunPurpose },
  reason:
    | "job_failed"
    | "funding_ready"
    | "mail_admission"
    | "ask_outcome" = "job_failed",
): Promise<Date | null> {
  const current = currentRunClaim(params);
  if (!current || (reason === "job_failed" && !current.recovered)) return null;
  const runId = runEntityId.parse(params.runId);
  const [pausedStatus, failureCode] = (
    {
      job_failed: ["failed", "job_failed"],
      funding_ready: ["paused_auth", "execution_limit"],
      mail_admission: ["paused", MAIL_DISCOVERY_ADMISSION_WAIT],
      ask_outcome: ["paused", RUN_ASK_OUTCOME_WAIT],
    } as const
  )[reason];
  try {
    const recoverAt = await withTransactionDatabase(db, async (tx) => {
      const mailbox = await lockMailDiscoveryRunAdmission(tx, runId);
      const [mailOwner] = mailbox
        ? await getDb(tx)
            .select({
              ...getTableColumns(runTable),
              admissionPromotionAt: sql<
                string | null
              >`(SELECT p.cursor->>${PASS_MEMBER_KEY}
                FROM "Pass" p WHERE p.name = ${RUN_EXECUTE_PASS} AND p.key = ${runTable.id}::text)`,
            })
            .from(runTable)
            .where(eq(runTable.id, runId))
            .for("update")
        : [];
      if (
        mailOwner &&
        mailbox &&
        (mailOwner.ledgerPartyId !== mailbox.ledgerPartyId ||
          mailboxDiscoveryInput.parse(mailOwner.input).mailboxId !==
            mailbox.mailboxId)
      )
        throw new Error("Mail discovery admission identity changed");
      const scope = mailOwner
        ? retainedMailDiscoveryScope(mailOwner)
        : undefined;
      const discoveryProgress = mailboxDiscoveryProgress.safeParse(
        mailOwner?.progress,
      ).data;
      const recovery =
        reason !== "mail_admission" ||
        discoveryProgress?.admissionClass !== "automatic";
      const successor = related(runTable, (next) =>
        eq(next.predecessorRunId, outer(runTable.id)),
      ).exists();
      const eligible =
        mailOwner &&
        !mailOwner.deletedAt &&
        !mailOwner.retiredAt &&
        mailOwner.status === pausedStatus &&
        mailOwner.failureCode === failureCode;
      const retryUntil = discoveryProgress?.databaseRetry?.until;
      if (
        eligible &&
        reason === "mail_admission" &&
        !mailOwner.admissionPromotionAt &&
        retryUntil &&
        Date.parse(retryUntil) > Date.now()
      )
        return new Date(retryUntil);
      const admission: Awaited<ReturnType<typeof mailDiscoveryAdmission>> =
        eligible && mailbox && scope
          ? await mailDiscoveryAdmission(tx, {
              ...mailbox,
              scope,
              runId,
              recovery,
            })
          : "available";
      const decision = admission;
      if (eligible && mailbox && scope && decision !== "available") {
        const progress = mailboxDiscoveryProgress.parse(mailOwner.progress);
        const previous =
          reason === "mail_admission" ? progress.admissionRecovery : undefined;
        const admissionRecovery = {
          reason: decision,
          ...(mailOwner.admissionPromotionAt
            ? { memberRequestedAt: mailOwner.admissionPromotionAt }
            : {}),
          checks:
            previous?.reason === decision &&
            previous.memberRequestedAt ===
              (mailOwner.admissionPromotionAt ?? undefined)
              ? Math.min(previous.checks + 1, 4)
              : 1,
        };
        const [queued] = await getDb(tx)
          .update(runTable)
          .set({
            status: "paused",
            failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
            dispatchError:
              decision === "ask_outcome"
                ? "Mail discovery is waiting for a member to settle its shared cursor"
                : decision === "scope_busy"
                  ? "Mail discovery is waiting for its shared search cursor"
                  : "Mail discovery is queued for shared search capacity",
            // The attempt names the generation that waits: admission counts
            // a waiter only while its Pass is live at that generation, and one
            // it cannot see has no place in line.
            progress: sql`coalesce(${runTable.progress}, '{}'::jsonb) || ${JSON.stringify(
              {
                discoveryScope: scope,
                admissionClass: recovery ? "recovery" : "automatic",
                admissionRecovery,
                admissionRequestedAt:
                  progress.admissionRequestedAt ?? new Date().toISOString(),
              },
            )}::jsonb || jsonb_build_object('attempt', ${current.generation}::int)`,
          })
          .where(
            and(
              eq(runTable.id, runId),
              isNull(runTable.deletedAt),
              isNull(runTable.retiredAt),
              not(successor),
            ),
          )
          .returning({ id: runTable.id });
        if (!queued) return null;
        await assertWorkflowEffect(tx);
        const at =
          decision === "ask_outcome"
            ? nextMailCheck()
            : mailAdmissionRecoveryAt(admissionRecovery.checks);
        log.info("Mail discovery admission waiting", {
          admissionReason: decision,
          recoveryCheck: admissionRecovery.checks,
          recoveryAt: at.toISOString(),
        });
        return at;
      }

      const [resumed] = await getDb(tx)
        .update(runTable)
        .set({
          status: "running",
          endedAt: null,
          failureCode: null,
          dispatchError: null,
          progress: sql`(coalesce(${runTable.progress}, '{}'::jsonb) - 'fundingReleasedAt' - 'admissionRequestedAt' - 'admissionRecovery') || ${JSON.stringify(scope ? { discoveryScope: scope, admissionClass: recovery ? "recovery" : "automatic" } : {})}::jsonb || jsonb_build_object('attempt', ${current.generation}::int)`,
        })
        .where(
          and(
            eq(runTable.id, runId),
            eq(runTable.status, pausedStatus),
            eq(runTable.failureCode, failureCode),
            isNull(runTable.deletedAt),
            isNull(runTable.retiredAt),
            not(successor),
          ),
        )
        .returning({ id: runTable.id });
      // Run-before-Pass ordering matches launch/control. A member stop or stale
      // generation rolls the restoration back before any domain work can run.
      if (resumed) await assertWorkflowEffect(tx);
      return null;
    });
    return recoverAt;
  } catch (error) {
    const deferred =
      params.purpose === "mail_discovery"
        ? mailDiscoveryBackpressure(error)
        : undefined;
    if (deferred) throw deferred;
    const pg = findPgError(error);
    if (pg?.code === "23505" && pg.constraint?.startsWith("Run_one_active_")) {
      const wait = new WorkDeferredError(
        "Run recovery is waiting for another active Run",
        new Date(Date.now() + 30_000),
        "provider_capacity",
      );
      wait.cause = error;
      throw wait;
    }
    throw error;
  }
}

/** What a discovery page reads of its Run: never the progress history. */
const discoveryClaimColumns = {
  id: runTable.id,
  ledgerPartyId: runTable.ledgerPartyId,
  actorUserId: runTable.actorUserId,
  shortcode: runTable.shortcode,
  input: runTable.input,
  progress: runTable.progress,
};
type ClaimedDiscoveryRun = Pick<
  typeof runTable.$inferSelect,
  keyof typeof discoveryClaimColumns
>;

export function claimWorkflowRun(
  db: Database,
  params: WorkflowRunParams,
  projection: "id",
): Promise<{ id: RunId } | null>;
export function claimWorkflowRun(
  db: Database,
  params: WorkflowRunParams,
  projection: "discovery",
): Promise<ClaimedDiscoveryRun | null>;
export function claimWorkflowRun(
  db: Database,
  params: WorkflowRunParams,
): Promise<typeof runTable.$inferSelect | null>;
export async function claimWorkflowRun(
  db: Database,
  params: WorkflowRunParams,
  projection?: "id" | "discovery",
) {
  await assertWorkflowEffect(db);
  const current = currentRunClaim(params);
  if (!current) return null;
  const [row] = await getDb(db)
    .select(
      projection === "id"
        ? { id: runTable.id }
        : projection === "discovery"
          ? discoveryClaimColumns
          : getTableColumns(runTable),
    )
    .from(runTable)
    .where(
      and(
        eq(runTable.id, runEntityId.parse(params.runId)),
        eq(runTable.status, "running"),
        isNull(runTable.deletedAt),
        isNull(runTable.retiredAt),
      ),
    )
    .limit(1);
  return row ?? null;
}
