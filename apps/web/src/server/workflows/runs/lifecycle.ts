import { runEntityId, type RunId } from "@cubby/schemas/identifiers";
import {
  mailboxDiscoveryInput,
  mailboxDiscoveryProgress,
  MAIL_DISCOVERY_ADMISSION_WAIT,
  HISTORICAL_MAIL_IMPORT_OFF,
  HISTORICAL_MAIL_IMPORT_OFF_LABEL,
} from "@cubby/schemas/mailbox-research";
import {
  runStatus,
  runWorkClass,
  type ExecutedRunPurpose,
  type RunPurpose,
} from "@cubby/schemas/run-fields";
import { runStepState } from "@cubby/schemas/run-step";
import {
  and,
  not,
  or,
  eq,
  getTableColumns,
  isNotNull,
  isNull,
  sql,
} from "drizzle-orm";
import { z } from "zod";

import {
  historyDisabledForRun,
  lockMailDiscoveryRunAdmission,
  mailDiscoveryActiveConflict,
  LEGACY_CONTROLLED_MAIL_WAIT,
  mailDiscoveryAdmission,
  retainedMailDiscoveryScope,
} from "~/domains/purchase-import/server/repo/gmail/discovery-admission";
import { runPassMemberRequested } from "~/domains/run/server/repo/run-execution";
import { recordRunProgress as recordProgress } from "~/domains/run/server/repo/run-progress";
import { queueRunSummary } from "~/domains/run/server/repo/run-summary-job";
import {
  backoffMs,
  PASS_MEMBER_KEY,
} from "~/domains/run/server/repo/run-timing";
import { describeErrorCauses } from "~/lib/error-diagnostics";
import type { UnparsedError } from "~/lib/error-utils";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { related, outer } from "~/server/db/helpers/related";
import { repositoryAfterCommit } from "~/server/db/repository-access.boundary";
import { run as runTable } from "~/server/db/retained-tables";
import { createAppError } from "~/server/errors/app-error";
import {
  findPgError,
  isTransientConnectionError,
} from "~/server/errors/db-errors";
import {
  WorkDeferredError,
  WorkPausedError,
  WorkSupersededError,
} from "~/server/errors/work-errors";
import { canonicalJson } from "~/server/lib/canonical-json";
import { createLogger } from "~/server/observability/log";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
  hostedRunStepPurposeSchema,
  type HostedRunStepPurpose,
} from "~/server/worker/background-jobs";
import {
  assertWorkflowEffect,
  currentRunExecution,
} from "~/server/workflows/runs/execution";

import { type WorkflowRunParams } from "./contract";
import { startOrResumeRunActor } from "./run-actor";

export { startOrResumeRunActor };

const log = createLogger("workflow");

/**
 * Whether a failure stops the page instead of failing it: a pause, a deferral,
 * a superseded turn, or any error carrying a `retryAt` (a provider's rate limit
 * outside a kernel work context).
 */
function stopsRunPage(error: UnparsedError): boolean {
  for (
    let cause: unknown = error, depth = 0;
    cause instanceof Error && depth < 16;
    cause = cause.cause, depth++
  ) {
    if (
      cause instanceof WorkPausedError ||
      cause instanceof WorkDeferredError ||
      cause instanceof WorkSupersededError ||
      ("retryAt" in cause && cause.retryAt != null)
    )
      return true;
  }
  return false;
}
const MAIL_DISCOVERY_CONNECTION_FAILURE_LIMIT = 6;

/** A freed mailbox wakes no waiter, so each one checks again. Repeated denials back off with jitter. */
const mailAdmissionRecoveryAt = (checks = 1): Date =>
  new Date(
    Date.now() +
      ([5, 15, 30, 60][Math.max(0, checks - 1)] ?? 60) *
        60_000 *
        (0.9 + Math.random() * 0.2),
  );

export const runFailureText = (
  error: Error | string,
  sentryEventId?: string,
) => {
  const causes = describeErrorCauses(error).causes;
  const status = causes.find((cause) => cause.status)?.status;
  const first = causes[0]?.message ?? String(error);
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
  if (stopsRunPage(error)) return undefined;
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

async function canLaunchMailDiscovery(
  tx: Database,
  owner: typeof runTable.$inferSelect,
  input: LaunchWorkflowRunInput,
  historyParked: boolean,
) {
  if (
    owner.purpose === "mail_discovery" &&
    (await historyDisabledForRun(tx, owner.id))
  ) {
    if (!input.automatic)
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        HISTORICAL_MAIL_IMPORT_OFF_LABEL,
      );
    return false;
  }
  if (
    input.automatic &&
    owner.purpose === "mail_discovery" &&
    owner.status !== "running" &&
    !(
      owner.status === "paused" &&
      (owner.failureCode === MAIL_DISCOVERY_ADMISSION_WAIT ||
        owner.failureCode === LEGACY_CONTROLLED_MAIL_WAIT ||
        historyParked)
    )
  )
    return false;
  return true;
}

type LaunchedWorkflowRun = { attempt: number; instanceId: string };

function mailDiscoveryLaunchState(
  admitted: boolean,
  historyPause: ReturnType<
    typeof mailboxDiscoveryProgress.parse
  >["historyPause"],
) {
  if (historyPause)
    return {
      status: runStatus.enum.paused_auth,
      failureCode: "execution_limit",
      dispatchError: historyPause.dispatchError,
    };
  if (admitted)
    return {
      status: runStatus.enum.running,
      failureCode: null,
      dispatchError: null,
    };
  return {
    status: runStatus.enum.paused,
    failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
    dispatchError: "Mail discovery is queued for shared search capacity",
  };
}

async function launchMailDiscoveryRunActor(
  tx: Database,
  ctx: {
    owner: typeof runTable.$inferSelect;
    input: LaunchWorkflowRunInput;
    historyParked: boolean;
    historyPause: ReturnType<
      typeof mailboxDiscoveryProgress.parse
    >["historyPause"];
    admitted: boolean;
    admissionProgress: Record<string, unknown>;
  },
): Promise<LaunchedWorkflowRun | null> {
  const {
    owner,
    input,
    historyParked,
    historyPause,
    admitted,
    admissionProgress,
  } = ctx;
  const currentAttempt =
    progressAttempt.safeParse(owner.progress).data?.attempt ?? 0;
  const actorLive =
    currentAttempt > 0 &&
    (owner.status === "running" ||
      (owner.status === "paused" &&
        owner.failureCode === MAIL_DISCOVERY_ADMISSION_WAIT));
  if (input.automatic && !actorLive && !historyParked && currentAttempt > 0)
    return null;
  if (owner.status === "completed" && !(await runOwesWork(tx, input.runId))) {
    if (input.automatic) return null;
    throw new Error("Completed Run cannot be relaunched; create a new Run");
  }
  const generation = actorLive ? currentAttempt : currentAttempt + 1;
  const effectiveMemberRequested = Boolean(
    input.memberRequested || !input.automatic,
  );
  const memberProgress = effectiveMemberRequested
    ? { [PASS_MEMBER_KEY]: new Date().toISOString() }
    : {};
  // An automatic relaunch of work that is already waiting leaves its delayed
  // continuation in charge. Any other launch runs now.
  const keepsDeferral =
    !effectiveMemberRequested &&
    actorLive &&
    (owner.status === "running" || !admitted);
  await getDb(tx)
    .update(runTable)
    .set({
      ...mailDiscoveryLaunchState(admitted, historyPause),
      endedAt: null,
      progress: sql`(coalesce(${runTable.progress}, '{}'::jsonb) - 'historyPause' - 'fundingReleasedAt' - 'fundingWaitUntil' - 'admissionRequestedAt' ${keepsDeferral ? sql`` : sql`- 'deferredUntil'`} ${effectiveMemberRequested || actorLive ? sql`` : sql`- ${PASS_MEMBER_KEY}`} ${admitted || input.memberRequested || !input.automatic ? sql`- 'admissionRecovery' - 'slotYield'` : sql``} ${input.memberRequested || !input.automatic ? sql`- 'databaseRetry'` : sql``}) || ${JSON.stringify({ ...admissionProgress, ...memberProgress })}::jsonb || jsonb_build_object('attempt', ${generation}::int)`,
    })
    .where(eq(runTable.id, input.runId));
  // Always enqueue an idempotent run_step job after commit so a previously
  // lost enqueue is recovered cleanly.
  await repositoryAfterCommit(tx, async () => {
    await startOrResumeRunActor({
      runId: input.runId,
      purpose: "mail_discovery",
      reason: input.automatic ? "launch" : "member_launch",
    });
  });
  return {
    attempt: generation,
    instanceId: `run:${input.runId}`,
  };
}

export async function launchWorkflowRun(
  db: Database,
  input: LaunchWorkflowRunInput & { automatic: true },
): Promise<LaunchedWorkflowRun | null>;
export async function launchWorkflowRun(
  db: Database,
  input: LaunchWorkflowRunInput & { automatic?: false },
): Promise<LaunchedWorkflowRun>;
/**
 * Run is provenance/history. Its kernel Pass or RunDO host owns execution, retry, pause and cancellation.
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
      .for("no key update");
    if (!owner) throw new Error("Run no longer exists");
    const historyParked = owner.failureCode === HISTORICAL_MAIL_IMPORT_OFF;
    if (!(await canLaunchMailDiscovery(tx, owner, input, historyParked)))
      return null;
    if (
      mailbox &&
      (owner.ledgerPartyId !== mailbox.ledgerPartyId ||
        mailboxDiscoveryInput.parse(owner.input).mailboxId !==
          mailbox.mailboxId)
    )
      throw new Error("Mail discovery admission identity changed");
    const historyPause = historyParked
      ? mailboxDiscoveryProgress.parse(owner.progress).historyPause
      : undefined;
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
      !historyPause &&
      (!mailbox ||
        !scope ||
        owner.status === "running" ||
        (await mailDiscoveryAdmission(tx, {
          ...mailbox,
          scope,
          runId: owner.id,
          recovery,
          memberRequested: input.memberRequested,
        })) === "available");
    const admissionProgress = scope
      ? {
          discoveryScope: scope,
          admissionClass: recovery ? "recovery" : "automatic",
          ...(!admitted
            ? {
                admissionRequestedAt:
                  mailboxDiscoveryProgress.parse(owner.progress)
                    .admissionRequestedAt ??
                  // An earlier release kept no place in line for this request.
                  (owner.failureCode === LEGACY_CONTROLLED_MAIL_WAIT
                    ? owner.createdAt
                    : new Date()
                  ).toISOString(),
              }
            : {}),
        }
      : {};
    if (
      input.automatic &&
      ["completed", "failed", "cancelled"].includes(owner.status)
    )
      return null;
    return launchMailDiscoveryRunActor(tx, {
      owner,
      input,
      historyParked,
      historyPause,
      admitted,
      admissionProgress,
    });
  }).catch((error: unknown) => {
    const deferred = mailDiscoveryBackpressure(error);
    throw deferred ?? activeSlotRefusal(input, error) ?? error;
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

export const progressAttempt = z.object({
  attempt: z.number().int().nonnegative(),
});

/** Whether a finished Run still owes queued steps a relaunch would run. */
async function runOwesWork(tx: Database, runId: RunId) {
  const pending = await getDb(tx).execute<{ pending: boolean }>(sql`SELECT
    EXISTS (SELECT 1 FROM "RunStep" s WHERE s."runId"=${runId}::uuid AND s.state=${runStepState.enum.queued})
    AS pending`);
  return pending.rows[0]?.pending ?? false;
}

export function hasMemberRequestProgress(progress: unknown): boolean {
  return (
    typeof progress === "object" &&
    progress !== null &&
    PASS_MEMBER_KEY in progress &&
    progress[PASS_MEMBER_KEY] !== null &&
    progress[PASS_MEMBER_KEY] !== undefined
  );
}

const mailDiscoveryAdmissionWaitPatch = (conflict: string) => ({
  status: "paused" as const,
  failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
  dispatchError:
    conflict === "broad_busy"
      ? "Waiting for the broad mailbox crawl to release its slot"
      : "Mail discovery is queued for shared search capacity",
});

async function launchHostedPassRunActor(
  tx: Database,
  ctx: {
    owner: typeof runTable.$inferSelect;
    input: Omit<LaunchWorkflowRunInput, "purpose"> & {
      purpose: HostedRunStepPurpose;
    };
  },
): Promise<LaunchedWorkflowRun | null> {
  const { owner, input } = ctx;
  const currentAttempt =
    progressAttempt.safeParse(owner.progress).data?.attempt ?? 0;
  const actorLive = currentAttempt > 0 && owner.status === "running";
  const effectiveMemberRequested = Boolean(
    input.memberRequested ||
    runWorkClass(owner) === "immediate" ||
    hasMemberRequestProgress(owner.progress) ||
    (!input.automatic && owner.status !== "running"),
  );
  if (input.automatic) {
    if (!actorLive && currentAttempt > 0) return null;
    if (actorLive) {
      await repositoryAfterCommit(tx, async () => {
        await enqueueBackgroundJob({
          version: BACKGROUND_JOB_MESSAGE_VERSION,
          kind: "run_step",
          runId: input.runId,
          purpose: input.purpose,
          reason: input.memberRequested ? "member_wake" : "automatic_revive",
        });
      });
      return {
        attempt: currentAttempt,
        instanceId: `run:${input.runId}`,
      };
    }
  }
  if (owner.status === "completed") {
    if (input.automatic) return null;
    if (!(await runOwesWork(tx, input.runId)))
      throw new Error("Completed Run cannot be relaunched; create a new Run");
  }
  const generation = actorLive ? currentAttempt : currentAttempt + 1;
  const memberProgress = effectiveMemberRequested
    ? { [PASS_MEMBER_KEY]: new Date().toISOString() }
    : {};
  await getDb(tx)
    .update(runTable)
    .set({
      status: "running",
      endedAt: null,
      failureCode: null,
      dispatchError: null,
      progress: sql`(coalesce(${runTable.progress}, '{}'::jsonb) - 'fundingReleasedAt' - 'fundingWaitUntil' - 'admissionRequestedAt' - 'deferredUntil' ${effectiveMemberRequested ? sql`` : sql`- ${PASS_MEMBER_KEY}`}) || ${JSON.stringify(memberProgress)}::jsonb || jsonb_build_object('attempt', ${generation}::int)`,
    })
    .where(eq(runTable.id, input.runId));
  await repositoryAfterCommit(tx, async () => {
    await startOrResumeRunActor({
      runId: input.runId,
      purpose: input.purpose,
      reason: input.automatic ? "launch" : "member_launch",
    });
  });
  return {
    attempt: generation,
    instanceId: `run:${input.runId}`,
  };
}

/**
 * Launch, resume or retry a step-ledger or AI-work Run via direct `BACKGROUND_QUEUE` jobs.
 */
async function launchPassRun(
  db: Database,
  input: LaunchWorkflowRunInput & { purpose: ExecutedRunPurpose },
): Promise<LaunchedWorkflowRun | null> {
  return withTransactionDatabase(db, async (tx) => {
    const [owner] = await getDb(tx)
      .select()
      .from(runTable)
      .where(eq(runTable.id, input.runId))
      .for("no key update");
    if (!owner) throw new Error("Run no longer exists");
    if (
      input.automatic &&
      ["completed", "failed", "cancelled"].includes(owner.status)
    )
      return null;
    const parsedPurpose = hostedRunStepPurposeSchema.safeParse(input.purpose);
    if (!parsedPurpose.success) {
      throw new Error(`Unsupported hosted Run purpose: ${input.purpose}`);
    }
    return launchHostedPassRunActor(tx, {
      owner,
      input: { ...input, purpose: parsedPurpose.data },
    });
  });
}

function currentRunClaim(params: WorkflowRunParams) {
  const current = currentRunExecution();
  if (!current || current.runId !== params.runId)
    throw new Error("Background Run execution requires its Run's claim");
  return current.generation === params.attempt ? current : null;
}

/**
 * The scheduler can park an idle Run. A live claim parks itself between
 * batches, with the same claim fence used for other admission transitions.
 */
export async function parkHistoricalMailDiscovery(
  db: Database,
  runId: RunId,
  params?: WorkflowRunParams,
): Promise<boolean | "enabled"> {
  return withTransactionDatabase(db, async (tx) => {
    const mailbox = await lockMailDiscoveryRunAdmission(tx, runId);
    if (!mailbox) return false;
    const [row] = await getDb(tx)
      .select()
      .from(runTable)
      .where(eq(runTable.id, runId))
      .for("no key update");
    if (!row || row.deletedAt || row.retiredAt) return false;
    if (!(await historyDisabledForRun(tx, runId))) return "enabled";
    if (
      row.status === "paused" &&
      row.failureCode === HISTORICAL_MAIL_IMPORT_OFF
    )
      return true;
    const historyPause =
      row.status === "paused_auth" && row.failureCode === "execution_limit"
        ? { kind: "funding", dispatchError: row.dispatchError }
        : null;
    if (
      !historyPause &&
      row.status !== "running" &&
      !(
        row.status === "paused" &&
        row.failureCode === MAIL_DISCOVERY_ADMISSION_WAIT
      )
    )
      return false;
    if (params) {
      if (
        !currentRunClaim(params) ||
        mailboxDiscoveryProgress.parse(row.progress).attempt !== params.attempt
      )
        return false;
      await assertWorkflowEffect(tx);
    }
    await getDb(tx)
      .update(runTable)
      .set({
        status: "paused",
        failureCode: HISTORICAL_MAIL_IMPORT_OFF,
        dispatchError: HISTORICAL_MAIL_IMPORT_OFF_LABEL,
        progress: sql`(${runTable.progress} - 'slotYield')
          || ${JSON.stringify(historyPause ? { historyPause } : {})}::jsonb`,
      })
      .where(eq(runTable.id, runId));
    return true;
  });
}

/**
 * Enforce single-active mailbox admission for a Run that is already `running`
 * (for example across a deploy while the DB trigger still permits multiple
 * running scopes). If a higher-priority or earlier `running` Run owns the
 * mailbox, demote this Run back to queued admission wait before paging.
 */
export async function recheckRunningMailDiscoveryAdmission(
  db: Database,
  params: WorkflowRunParams,
): Promise<Date | null> {
  const current = currentRunClaim(params);
  if (!current) return null;
  const runId = runEntityId.parse(params.runId);
  try {
    return await withTransactionDatabase(db, async (tx) => {
      const mailbox = await lockMailDiscoveryRunAdmission(tx, runId);
      if (!mailbox) return null;
      const conflict = await mailDiscoveryActiveConflict(tx, {
        ...mailbox,
        runId,
      });
      if (!conflict) return null;
      const [owner] = await getDb(tx)
        .select({
          ...getTableColumns(runTable),
          admissionPromotionAt: sql<
            string | null
          >`${runTable.progress}->>${PASS_MEMBER_KEY}`,
        })
        .from(runTable)
        .where(eq(runTable.id, runId))
        .for("no key update");
      if (
        !owner ||
        owner.status !== "running" ||
        owner.deletedAt ||
        owner.retiredAt
      )
        return null;
      if (
        owner.ledgerPartyId !== mailbox.ledgerPartyId ||
        mailboxDiscoveryInput.parse(owner.input).mailboxId !== mailbox.mailboxId
      )
        throw new Error("Mail discovery admission identity changed");
      const progress = mailboxDiscoveryProgress.parse(owner.progress);
      if (progress.attempt !== params.attempt) return null;
      const scope = retainedMailDiscoveryScope(owner);
      const recovery = progress.admissionClass === "recovery";
      const admissionRecovery = {
        reason: conflict,
        ...(owner.admissionPromotionAt
          ? { memberRequestedAt: owner.admissionPromotionAt }
          : {}),
        checks: 1,
      };
      const successor = related(runTable, (next) =>
        eq(next.predecessorRunId, outer(runTable.id)),
      ).exists();
      const [queued] = await getDb(tx)
        .update(runTable)
        .set({
          ...mailDiscoveryAdmissionWaitPatch(conflict),
          progress: sql`(coalesce(${runTable.progress}, '{}'::jsonb) - 'slotYield') || ${JSON.stringify(
            {
              discoveryScope: scope,
              admissionClass: recovery ? "recovery" : "automatic",
              admissionRecovery,
              admissionRequestedAt:
                progress.admissionRequestedAt ?? owner.createdAt.toISOString(),
            },
          )}::jsonb || jsonb_build_object('attempt', ${current.generation}::int)`,
        })
        .where(
          and(
            eq(runTable.id, runId),
            eq(runTable.status, "running"),
            isNull(runTable.deletedAt),
            isNull(runTable.retiredAt),
            not(successor),
          ),
        )
        .returning({ id: runTable.id });
      if (!queued) return null;
      await assertWorkflowEffect(tx);
      return mailAdmissionRecoveryAt(1);
    });
  } catch (error) {
    const deferred = mailDiscoveryBackpressure(error);
    if (deferred) throw deferred;
    throw error;
  }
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
  broadMail = false,
): Promise<Date | "failed" | null> {
  if (!currentRunClaim(params)) return null;
  const runId = runEntityId.parse(params.runId);
  const broadConnectionRetry = broadMail && wait.connectionLost;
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
    if (!broadConnectionRetry && (await runPassMemberRequested(tx, runId)))
      throw new WorkSupersededError();
  };
  const outcome = await withTransactionDatabase(db, async (tx) => {
    const mailbox = await lockMailDiscoveryRunAdmission(tx, runId);
    if (
      !mailbox ||
      (!broadConnectionRetry && (await runPassMemberRequested(tx, runId)))
    )
      return null;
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
        dispatchError: broadConnectionRetry
          ? "Mailbox history is waiting to retry a database connection"
          : "Mail discovery is queued again after database backpressure",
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
    return retryAt;
  });
  if (outcome !== "exhausted") return outcome;

  // Terminal writes use the household gate first. The mailbox lock from the
  // admission check is released before this transaction, and the claim is
  // fenced again before the terminal state can commit.
  return withTransactionDatabase(db, async (tx) => {
    const [locked] = await getDb(tx)
      .select({ id: runTable.id })
      .from(runTable)
      .where(eligible)
      .for("no key update");
    if (!locked) return null;
    await fence(tx);
    const [failed] = await getDb(tx)
      .update(runTable)
      .set({
        status: "failed",
        endedAt: new Date(),
        failureCode: "mail_discovery_connection_failed",
        dispatchError: `Mail discovery lost its database connection ${MAIL_DISCOVERY_CONNECTION_FAILURE_LIMIT} times at the same checkpoint. Retry the Run to continue.`,
        progress: sql`coalesce(${runTable.progress}, '{}'::jsonb) || '{"phase":"failed"}'::jsonb`,
      })
      .where(eligible)
      .returning({ id: runTable.id });
    if (!failed) return null;
    await queueRunSummary(tx, runId, { requireDelivery: true });
    return "failed";
  });
}

function promotedDuringDiscoveryRetry(
  scope: ReturnType<typeof retainedMailDiscoveryScope> | undefined,
  promotionAt: string | null | undefined,
  retryRequestedAt: string | undefined,
): boolean {
  if (!promotionAt) return false;
  if (scope?.kind !== "mailbox" || scope.mode !== "broad") return true;
  // Pass stores a UTC Postgres timestamp without timezone; RunDO stores ISO-8601.
  // The original promotion cannot waive cooldowns recorded after it.
  const parsedPromotion = Date.parse(
    promotionAt.endsWith("Z") || /[+-]\d{2}:\d{2}$/u.test(promotionAt)
      ? promotionAt
      : `${promotionAt}Z`,
  );
  return Boolean(
    retryRequestedAt && parsedPromotion > Date.parse(retryRequestedAt),
  );
}

/**
 * A recovered or woken Run Pass restores its own Run under its fence. Returns
 * when a mail discovery Run denied admission next checks it. A funding wake
 * only owns the resumed page when its own transition succeeded.
 */
export async function resumeClaimedWorkflowRun(
  db: Database,
  params: WorkflowRunParams & { purpose: RunPurpose },
  reason: "job_failed" | "funding_ready" | "mail_admission" = "job_failed",
): Promise<Date | "funding_resumed" | null> {
  const current = currentRunClaim(params);
  if (!current || (reason === "job_failed" && !current.recovered)) return null;
  const runId = runEntityId.parse(params.runId);
  const [pausedStatus, failureCode] = (
    {
      job_failed: ["failed", "job_failed"],
      funding_ready: ["paused_auth", "execution_limit"],
      mail_admission: ["paused", MAIL_DISCOVERY_ADMISSION_WAIT],
    } as const
  )[reason];
  const requiresFundingRelease =
    reason === "funding_ready" && params.purpose === "mail_discovery";
  const released = requiresFundingRelease
    ? isNotNull(sql`${runTable.progress}->>'fundingReleasedAt'`)
    : undefined;
  try {
    const recoverAt = await withTransactionDatabase(db, async (tx) => {
      const mailbox = await lockMailDiscoveryRunAdmission(tx, runId);
      const [mailOwner] = mailbox
        ? await getDb(tx)
            .select({
              ...getTableColumns(runTable),
              admissionPromotionAt: sql<
                string | null
              >`${runTable.progress}->>${PASS_MEMBER_KEY}`,
            })
            .from(runTable)
            .where(eq(runTable.id, runId))
            .for("no key update")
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
      if (requiresFundingRelease && !discoveryProgress?.fundingReleasedAt)
        return null;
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
      if (mailOwner && (await historyDisabledForRun(tx, mailOwner.id)))
        return null;
      const retry = discoveryProgress?.databaseRetry;
      const promotedDuringRetry = promotedDuringDiscoveryRetry(
        scope,
        mailOwner?.admissionPromotionAt,
        discoveryProgress?.admissionRequestedAt,
      );
      const retryOverride =
        retry && promotedDuringRetry
          ? sql`|| ${JSON.stringify({ databaseRetry: { ...retry, until: new Date().toISOString() } })}::jsonb`
          : sql``;
      if (
        eligible &&
        reason === "mail_admission" &&
        retry &&
        !promotedDuringRetry &&
        Date.parse(retry.until) > Date.now()
      )
        return new Date(retry.until);
      const decision: Awaited<ReturnType<typeof mailDiscoveryAdmission>> =
        eligible && mailbox && scope
          ? await mailDiscoveryAdmission(tx, {
              ...mailbox,
              scope,
              runId,
              recovery,
            })
          : "available";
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
            ...mailDiscoveryAdmissionWaitPatch(decision),
            // The attempt names the generation that waits: admission counts
            // a waiter only while its Pass is live at that generation, and one
            // it cannot see has no place in line.
            progress: sql`(coalesce(${runTable.progress}, '{}'::jsonb) - 'slotYield') || ${JSON.stringify(
              {
                discoveryScope: scope,
                admissionClass: recovery ? "recovery" : "automatic",
                admissionRecovery,
                admissionRequestedAt:
                  progress.admissionRequestedAt ?? new Date().toISOString(),
              },
            )}::jsonb || jsonb_build_object('attempt', ${current.generation}::int) ${retryOverride}`,
          })
          .where(
            and(
              eq(runTable.id, runId),
              isNull(runTable.deletedAt),
              isNull(runTable.retiredAt),
              not(successor),
              released,
              sql`coalesce((${runTable.progress}->>'attempt')::int, 1) = ${current.generation}`,
            ),
          )
          .returning({ id: runTable.id });
        await assertWorkflowEffect(tx);
        if (!queued) return null;
        const at = mailAdmissionRecoveryAt(admissionRecovery.checks);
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
          progress: sql`(coalesce(${runTable.progress}, '{}'::jsonb) - 'fundingReleasedAt' - 'fundingWaitUntil' - 'admissionRequestedAt' - 'admissionRecovery' - 'slotYield') || ${JSON.stringify(scope ? { discoveryScope: scope, admissionClass: recovery ? "recovery" : "automatic" } : {})}::jsonb || jsonb_build_object('attempt', ${current.generation}::int) ${retryOverride}`,
        })
        .where(
          and(
            eq(runTable.id, runId),
            eq(runTable.status, pausedStatus),
            eq(runTable.failureCode, failureCode),
            isNull(runTable.deletedAt),
            isNull(runTable.retiredAt),
            not(successor),
            released,
            sql`coalesce((${runTable.progress}->>'attempt')::int, 1) = ${current.generation}`,
          ),
        )
        .returning({ id: runTable.id });
      // Run-before-Pass ordering matches launch/control. A member stop or stale
      // generation rolls the restoration back before any domain work can run.
      await assertWorkflowEffect(tx);
      return reason === "funding_ready" && resumed
        ? ("funding_resumed" as const)
        : null;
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

const discoveryStepSnapshotSchema = z.object({
  attempt: z.number().int().nonnegative().optional(),
  pagesDone: z.number().int().nonnegative().optional(),
  discoveryStepCursor: z.json().nullable().optional(),
  discoveryStepSeq: z.number().int().nonnegative().optional(),
});

const discoveryCursorPositionSchema = z.object({
  phase: z.enum(["retained", "deferred", "list", "save"]),
  after: z.string().optional(),
  index: z.number().int().nonnegative(),
});

const DISCOVERY_PHASE_ORDER = {
  retained: 0,
  deferred: 1,
  list: 2,
  save: 3,
} as const;

export function mailDiscoveryCheckpointSnapshot(progress: unknown): {
  cursor: z.JSONType | null;
  pagesDone: number;
  stepSeq: number;
} {
  const parsed = discoveryStepSnapshotSchema.safeParse(progress).data;
  return {
    cursor: parsed?.discoveryStepCursor ?? null,
    pagesDone: parsed?.pagesDone ?? 0,
    stepSeq: parsed?.discoveryStepSeq ?? 0,
  };
}

/**
 * Compares two mail discovery step cursors in forward progress order:
 * negative if `next` is behind `current`, 0 if equivalent, positive if ahead.
 */
function compareMailDiscoveryCursor(
  next: z.JSONType | null,
  current: z.JSONType | null,
): number {
  if (current === null) return next === null ? 0 : 1;
  if (next === null) return -1;
  const parsedNext = discoveryCursorPositionSchema.safeParse(next).data;
  const parsedCurrent = discoveryCursorPositionSchema.safeParse(current).data;
  if (!parsedNext || !parsedCurrent) return 0;
  if (parsedNext.index !== parsedCurrent.index) {
    return parsedNext.index - parsedCurrent.index;
  }
  const phaseDiff =
    DISCOVERY_PHASE_ORDER[parsedNext.phase] -
    DISCOVERY_PHASE_ORDER[parsedCurrent.phase];
  if (phaseDiff !== 0) return phaseDiff;
  const nextAfter = parsedNext.after ?? "";
  const currentAfter = parsedCurrent.after ?? "";
  return nextAfter.localeCompare(currentAfter);
}

/**
 * Atomically saves the next `mail_discovery` step cursor only if the Run is
 * still live on `generation`, no simultaneous delivery of the same attempt has
 * already advanced `discoveryStepSeq` or `discoveryStepCursor`, and the new
 * cursor does not regress behind live `pagesDone`.
 */
export async function saveMonotonicMailDiscoveryCursor(
  db: Database,
  input: {
    runId: RunId;
    generation: number;
    observedCursor: z.JSONType | null;
    observedPagesDone: number;
    observedStepSeq: number;
    nextCursor: z.JSONType | null;
  },
): Promise<{ saved: true } | { saved: false; reason: string }> {
  return withTransactionDatabase(db, async (tx) => {
    const [locked] = await getDb(tx)
      .select({
        id: runTable.id,
        status: runTable.status,
        purpose: runTable.purpose,
        deletedAt: runTable.deletedAt,
        retiredAt: runTable.retiredAt,
        progress: runTable.progress,
      })
      .from(runTable)
      .where(eq(runTable.id, input.runId))
      .for("no key update");
    if (
      !locked ||
      locked.deletedAt ||
      locked.retiredAt ||
      locked.purpose !== "mail_discovery" ||
      locked.status !== "running"
    ) {
      return { saved: false, reason: "interrupted" };
    }
    const liveAttempt =
      progressAttempt.safeParse(locked.progress).data?.attempt || 1;
    if (liveAttempt !== input.generation) {
      return { saved: false, reason: "interrupted" };
    }
    const live = mailDiscoveryCheckpointSnapshot(locked.progress);
    if (
      live.stepSeq !== input.observedStepSeq ||
      canonicalJson(live.cursor) !== canonicalJson(input.observedCursor)
    ) {
      return { saved: false, reason: "checkpoint_advanced" };
    }
    const nextPos = discoveryCursorPositionSchema.safeParse(
      input.nextCursor,
    ).data;
    if (
      nextPos &&
      live.pagesDone > input.observedPagesDone &&
      nextPos.index < live.pagesDone
    ) {
      return { saved: false, reason: "pages_advanced" };
    }
    if (
      input.observedCursor !== null &&
      compareMailDiscoveryCursor(input.nextCursor, live.cursor) < 0
    ) {
      const livePos = discoveryCursorPositionSchema.safeParse(live.cursor).data;
      const sameIndexRelist =
        nextPos?.phase === "list" &&
        livePos?.phase === "save" &&
        nextPos.index === livePos.index;
      if (!sameIndexRelist) {
        return { saved: false, reason: "cursor_regressed" };
      }
    }
    const nextSeq = input.observedStepSeq + 1;
    await getDb(tx)
      .update(runTable)
      .set({
        progress: sql`coalesce(${runTable.progress}, '{}'::jsonb) || jsonb_build_object('discoveryStepCursor', ${JSON.stringify(input.nextCursor)}::jsonb, 'discoveryStepSeq', ${nextSeq}::int)`,
        heartbeatAt: new Date(),
      })
      .where(eq(runTable.id, input.runId));
    return { saved: true };
  });
}
