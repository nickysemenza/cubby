import { runEntityId, type RunId } from "@cubby/schemas/identifiers";
import { askState } from "@cubby/schemas/kernel/machinery";
import {
  mailboxDiscoveryInput,
  mailboxDiscoveryProgress,
  MAIL_DISCOVERY_ADMISSION_WAIT,
  HISTORICAL_MAIL_IMPORT_OFF,
  HISTORICAL_MAIL_IMPORT_OFF_LABEL,
} from "@cubby/schemas/mailbox-research";
import {
  mailReclassifyRunInput,
  RUN_ASK_OUTCOME_WAIT,
  runStatus,
  runWorkClass,
  sweepRunInput,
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
  historyDisabledForRun,
  lockMailDiscoveryRunAdmission,
  mailDiscoveryActiveConflict,
  mailDiscoveryAdmission,
  retainedMailDiscoveryScope,
} from "~/server/domains/purchase-import/repo/gmail/discovery-admission";
import {
  releaseMailDiscoveryAdmission,
  queueMailAdmissionRelease,
} from "~/server/domains/purchase-import/repo/gmail/mail-admission-release";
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
import { retryDoCall } from "~/server/lib/do-retry";
import {
  getRunStub,
  hasRunActorBinding,
  isRunActorHostedPurpose,
} from "~/server/machinery/client";
import type { HostedRunPurpose } from "~/server/machinery/run/rpc";
import {
  assertWorkflowEffect,
  currentRunExecution,
} from "~/server/workflows/runs/execution";

import { type WorkflowRunParams } from "./contract";

const log = createLogger("workflow");
const MAIL_DISCOVERY_CONNECTION_FAILURE_LIMIT = 6;

export function toRunActorTrigger(
  trigger: string,
): "manual" | "scheduled" | "event" | "backfill" {
  if (
    trigger === "manual" ||
    trigger === "scheduled" ||
    trigger === "backfill"
  ) {
    return trigger;
  }
  if (trigger === "foreground") return "manual";
  return "event";
}

export function buildRunActorInput(
  owner: Pick<
    typeof runTable.$inferSelect,
    "purpose" | "actorUserId" | "ledgerPartyId" | "input"
  > & {
    agentSessionId?: string | null;
    dispatchEventId?: string | null;
  },
  scope?: ReturnType<typeof retainedMailDiscoveryScope>,
): Record<string, unknown> {
  if (owner.purpose === "mail_discovery") {
    const parsed = mailboxDiscoveryInput.safeParse(owner.input).data;
    return {
      kind: "mail_discovery",
      actorUserId: owner.actorUserId,
      ledgerPartyId: owner.ledgerPartyId,
      mailboxId: parsed?.mailboxId ?? null,
      broadMail: scope?.kind === "mailbox" && scope.mode === "broad",
    };
  }
  if (owner.purpose === "mail_reclassify") {
    const parsed = mailReclassifyRunInput.safeParse(owner.input).data;
    return {
      kind: "mail_reclassify",
      actorUserId: owner.actorUserId,
      ledgerPartyId: owner.ledgerPartyId,
      mailboxId: parsed?.mailboxId ?? null,
      mode: parsed?.mode ?? "relevance",
      retained: parsed?.retained === true,
      fallback: parsed?.fallback === true,
    };
  }
  if (owner.purpose === "sweep") {
    const parsed = sweepRunInput.safeParse(owner.input).data;
    return {
      kind: "sweep",
      actorUserId: owner.actorUserId,
      ledgerPartyId: owner.ledgerPartyId,
      families: parsed?.families.map((entry) => entry.family) ?? [],
    };
  }
  if (owner.purpose === "maintenance") {
    return {
      kind: "maintenance",
      actorUserId: owner.actorUserId,
      ledgerPartyId: owner.ledgerPartyId,
    };
  }
  if (owner.purpose === "mail_import" || owner.purpose === "photo_inventory") {
    return {
      kind: owner.purpose,
      actorUserId: owner.actorUserId,
      ledgerPartyId: owner.ledgerPartyId,
      ...(owner.agentSessionId ? { agentSessionId: owner.agentSessionId } : {}),
      ...(owner.dispatchEventId
        ? { dispatchEventId: owner.dispatchEventId }
        : {}),
    };
  }
  const base =
    z.record(z.string(), z.unknown()).safeParse(owner.input).data ?? {};
  return {
    ...base,
    kind: owner.purpose,
    actorUserId: owner.actorUserId,
    ledgerPartyId: owner.ledgerPartyId,
  };
}

/**
 * Start or resume a RunDO-hosted Run after Neon commit.
 * Handles fresh starts, parked resumes, and post-teardown retries transparently.
 */
export async function startOrResumeRunActor(input: {
  runId: string;
  purpose: HostedRunPurpose;
  generation: number;
  trigger: "manual" | "scheduled" | "event" | "backfill";
  memberRequested: boolean;
  actorInput: Record<string, unknown>;
  /** Current Neon Run.commitSeq so restarted/resumed actors never replay stale seqs. */
  commitSeqBase?: number;
  initialCursor?: Record<string, unknown>;
  runAfterMs?: number;
  event?: Record<string, unknown>;
  drainAdmitted?: boolean;
  reason?: string;
  preferStart?: boolean;
}): Promise<void> {
  const stub = getRunStub(input.runId);
  if (!stub) return;
  const commitSeqBase = Math.max(0, input.commitSeqBase ?? 0);
  await retryDoCall(
    async () => {
      if (input.preferStart) {
        const started = await stub.start({
          runId: input.runId,
          purpose: input.purpose,
          generation: input.generation,
          trigger: input.trigger,
          memberRequested: input.memberRequested,
          commitSeqBase,
          neonRowConfirmed: true,
          input: input.actorInput,
          ...(input.initialCursor
            ? { initialCursor: input.initialCursor }
            : {}),
          ...(input.runAfterMs !== undefined
            ? { runAfterMs: input.runAfterMs }
            : {}),
        });
        if (started.status !== "running") {
          await stub.resume({
            generation: input.generation,
            memberRequested: input.memberRequested,
            commitSeqBase,
            ...(input.runAfterMs !== undefined
              ? { runAfterMs: input.runAfterMs }
              : {}),
            reason: input.reason ?? "launch",
          });
        } else if (input.memberRequested && !started.memberRequested) {
          await stub.promote(input.generation);
        }
        if (input.event) {
          await stub.enqueueEvent(input.event, {
            generation: input.generation,
            memberRequested: input.memberRequested,
            drainAdmitted: input.drainAdmitted,
            runAfterMs: input.runAfterMs,
          });
        }
        return;
      }
      const resumed = await stub.resume({
        generation: input.generation,
        memberRequested: input.memberRequested,
        commitSeqBase,
        ...(input.runAfterMs !== undefined
          ? { runAfterMs: input.runAfterMs }
          : {}),
        reason: input.reason ?? "resume",
      });
      if (resumed.status === "empty") {
        await stub.start({
          runId: input.runId,
          purpose: input.purpose,
          generation: input.generation,
          trigger: input.trigger,
          memberRequested: input.memberRequested,
          commitSeqBase,
          neonRowConfirmed: true,
          input: input.actorInput,
          ...(input.initialCursor
            ? { initialCursor: input.initialCursor }
            : {}),
          ...(input.runAfterMs !== undefined
            ? { runAfterMs: input.runAfterMs }
            : {}),
        });
      }
      if (input.event) {
        await stub.enqueueEvent(input.event, {
          generation: input.generation,
          memberRequested: input.memberRequested,
          drainAdmitted: input.drainAdmitted,
          runAfterMs: input.runAfterMs,
        });
      }
    },
    { maxAttempts: 3 },
  );
}

/** A live mailbox owner releases waiters directly. Repeated capacity denials back off with jitter. */
export const mailAdmissionRecoveryAt = (checks = 1): Date =>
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
async function canLaunchMailDiscovery(
  tx: Database,
  owner: typeof runTable.$inferSelect,
  input: LaunchWorkflowRunInput,
  historyParked: boolean,
) {
  if (launchWaitsOnAsk(owner, input.automatic)) return false;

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
      (owner.failureCode === MAIL_DISCOVERY_ADMISSION_WAIT || historyParked)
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
  if (historyPause?.kind === "funding")
    return {
      status: runStatus.enum.paused_auth,
      failureCode: "execution_limit",
      dispatchError: historyPause.dispatchError,
    };
  if (historyPause)
    return {
      status: runStatus.enum.paused,
      failureCode: RUN_ASK_OUTCOME_WAIT,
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
    pass: Awaited<ReturnType<typeof readRunPass>>;
    historyParked: boolean;
    historyPause: ReturnType<
      typeof mailboxDiscoveryProgress.parse
    >["historyPause"];
    admitted: boolean;
    admissionProgress: Record<string, unknown>;
    scope: ReturnType<typeof retainedMailDiscoveryScope> | undefined;
  },
): Promise<LaunchedWorkflowRun | null> {
  const {
    owner,
    input,
    pass,
    historyParked,
    historyPause,
    admitted,
    admissionProgress,
    scope,
  } = ctx;
  const currentAttempt =
    progressAttempt.safeParse(owner.progress).data?.attempt ?? 0;
  const actorLive =
    owner.commitSeq !== null &&
    currentAttempt > 0 &&
    (owner.status === "running" ||
      (owner.status === "paused" &&
        owner.failureCode === MAIL_DISCOVERY_ADMISSION_WAIT));
  if (historyParked && pass?.state === "working") return null;
  if (
    input.automatic &&
    owner.commitSeq !== null &&
    !actorLive &&
    !historyParked &&
    currentAttempt > 0 &&
    owner.failureCode !== "controlled_mail_queued"
  )
    return null;
  if (owner.status === "completed" && !(await runOwesWork(tx, input.runId))) {
    if (input.automatic) return null;
    throw new Error("Completed Run cannot be relaunched; create a new Run");
  }
  const generation = actorLive ? currentAttempt : currentAttempt + 1;
  if (pass) {
    const { cancelWork } = await import("~/server/kernel/api");
    await cancelWork(tx, {
      table: "Pass",
      name: RUN_EXECUTE_PASS,
      key: input.runId,
    });
  }
  const effectiveMemberRequested = Boolean(
    input.memberRequested || !input.automatic,
  );
  const memberProgress = effectiveMemberRequested
    ? { [PASS_MEMBER_KEY]: new Date().toISOString() }
    : {};
  await getDb(tx)
    .update(runTable)
    .set({
      ...mailDiscoveryLaunchState(admitted, historyPause),
      endedAt: null,
      commitSeq: sql`coalesce(${runTable.commitSeq}, 0)`,
      progress: sql`(coalesce(${runTable.progress}, '{}'::jsonb) - 'historyPause' - 'fundingReleasedAt' - 'fundingWaitUntil' - 'admissionRequestedAt' ${effectiveMemberRequested ? sql`` : sql`- ${PASS_MEMBER_KEY}`} ${admitted || input.memberRequested || !input.automatic ? sql`- 'admissionRecovery' - 'slotYield'` : sql``} ${input.memberRequested || !input.automatic ? sql`- 'databaseRetry'` : sql``}) || ${JSON.stringify({ ...admissionProgress, ...memberProgress })}::jsonb || jsonb_build_object('attempt', ${generation}::int)`,
    })
    .where(eq(runTable.id, input.runId));
  // Always dispatch idempotent start/resume after commit so an orphaned Run whose
  // initial after-commit DO RPC failed is revived cleanly.
  const actorInput = buildRunActorInput(owner, scope);
  const actorTrigger = toRunActorTrigger(owner.trigger);
  const commitSeqBase = owner.commitSeq ?? 0;
  await repositoryAfterCommit(tx, async () => {
    await startOrResumeRunActor({
      runId: input.runId,
      purpose: "mail_discovery",
      generation,
      trigger: actorTrigger,
      memberRequested: effectiveMemberRequested,
      actorInput,
      commitSeqBase,
      preferStart: currentAttempt === 0 || actorLive,
      reason: input.automatic ? "launch" : "member_launch",
    });
  });
  if (!input.automatic) await reviveRunAsks(tx, input.runId);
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
      .for("update");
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
    const useRunActor =
      hasRunActorBinding() &&
      (isRunActorHostedPurpose(input.purpose) || owner.commitSeq !== null);
    if (useRunActor) {
      return launchMailDiscoveryRunActor(tx, {
        owner,
        input,
        pass,
        historyParked,
        historyPause,
        admitted,
        admissionProgress,
        scope,
      });
    }
    const live = pass && ["due", "waiting", "working"].includes(pass.state);
    if (historyParked && pass?.state === "working") return null;
    if (input.automatic && pass && !live && !historyParked) return null;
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
        ...mailDiscoveryLaunchState(admitted, historyPause),
        endedAt: null,
        progress: sql`(coalesce(${runTable.progress}, '{}'::jsonb) - 'historyPause' - 'fundingReleasedAt' - 'fundingWaitUntil' - 'admissionRequestedAt' ${admitted || input.memberRequested || !input.automatic ? sql`- 'admissionRecovery' - 'slotYield'` : sql``} ${input.memberRequested || !input.automatic ? sql`- 'databaseRetry'` : sql``}) || ${JSON.stringify(admissionProgress)}::jsonb || jsonb_build_object('attempt', ${generation}::int)`,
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

function hasMemberRequestProgress(progress: unknown): boolean {
  return (
    typeof progress === "object" &&
    progress !== null &&
    PASS_MEMBER_KEY in progress &&
    progress[PASS_MEMBER_KEY] !== null &&
    progress[PASS_MEMBER_KEY] !== undefined
  );
}

async function launchHostedPassRunActor(
  tx: Database,
  ctx: {
    owner: typeof runTable.$inferSelect;
    input: LaunchWorkflowRunInput & { purpose: HostedRunPurpose };
    pass: Awaited<ReturnType<typeof readRunPass>>;
  },
): Promise<LaunchedWorkflowRun | null> {
  const { owner, input, pass } = ctx;
  const currentAttempt =
    progressAttempt.safeParse(owner.progress).data?.attempt ?? 0;
  const actorLive =
    owner.commitSeq !== null &&
    currentAttempt > 0 &&
    owner.status === "running";
  const effectiveMemberRequested = Boolean(
    input.memberRequested ||
    runWorkClass(owner) === "immediate" ||
    hasMemberRequestProgress(owner.progress) ||
    (!input.automatic && owner.status !== "running"),
  );
  const actorInput = buildRunActorInput(owner);
  const actorTrigger = toRunActorTrigger(owner.trigger);
  const commitSeqBase = owner.commitSeq ?? 0;

  if (input.automatic && owner.commitSeq !== null) {
    if (!actorLive && currentAttempt > 0) return null;
    if (actorLive) {
      // Revive an orphaned Run whose initial post-commit DO RPC was lost without disturbing a live/parked actor.
      await repositoryAfterCommit(tx, async () => {
        const stub = getRunStub(input.runId);
        if (!stub) return;
        await retryDoCall(
          async () => {
            const state = await stub.state();
            if (state.status === "empty") {
              await stub.start({
                runId: input.runId,
                purpose: input.purpose,
                generation: currentAttempt,
                trigger: actorTrigger,
                memberRequested: effectiveMemberRequested,
                commitSeqBase,
                neonRowConfirmed: true,
                input: actorInput,
              });
            } else if (input.memberRequested && !state.memberRequested) {
              await stub.promote(currentAttempt);
            }
          },
          { maxAttempts: 2 },
        );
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
  if (pass) {
    const { cancelWork } = await import("~/server/kernel/api");
    await cancelWork(tx, {
      table: "Pass",
      name: RUN_EXECUTE_PASS,
      key: input.runId,
    });
  }
  // `mailReclassificationCheckpoint` is a strict Zod object, so never stamp extra keys onto it.
  const memberProgress =
    effectiveMemberRequested && input.purpose !== "mail_reclassify"
      ? { [PASS_MEMBER_KEY]: new Date().toISOString() }
      : {};
  await getDb(tx)
    .update(runTable)
    .set({
      status: "running",
      endedAt: null,
      failureCode: null,
      dispatchError: null,
      commitSeq: sql`coalesce(${runTable.commitSeq}, 0)`,
      progress:
        input.purpose === "mail_reclassify"
          ? sql`(coalesce(${runTable.progress}, '{}'::jsonb) - 'fundingWaitUntil' - 'fundingReleasedAt') || jsonb_build_object('attempt', ${generation}::int)`
          : sql`(coalesce(${runTable.progress}, '{}'::jsonb) - 'fundingReleasedAt' - 'fundingWaitUntil' - 'admissionRequestedAt' ${effectiveMemberRequested ? sql`` : sql`- ${PASS_MEMBER_KEY}`}) || ${JSON.stringify(memberProgress)}::jsonb || jsonb_build_object('attempt', ${generation}::int)`,
    })
    .where(eq(runTable.id, input.runId));
  await repositoryAfterCommit(tx, async () => {
    await startOrResumeRunActor({
      runId: input.runId,
      purpose: input.purpose,
      generation,
      trigger: actorTrigger,
      memberRequested: effectiveMemberRequested,
      actorInput,
      commitSeqBase,
      preferStart: currentAttempt === 0 || actorLive,
      reason: input.automatic ? "launch" : "member_launch",
    });
  });
  if (!input.automatic) await reviveRunAsks(tx, input.runId);
  return {
    attempt: generation,
    instanceId: `run:${input.runId}`,
  };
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
    const useRunActor =
      hasRunActorBinding() &&
      (isRunActorHostedPurpose(input.purpose) || owner.commitSeq !== null);
    if (useRunActor && isRunActorHostedPurpose(input.purpose)) {
      return launchHostedPassRunActor(tx, {
        owner,
        input: { ...input, purpose: input.purpose },
        pass,
      });
    }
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
        progress: sql`(coalesce(${runTable.progress}, '{}'::jsonb) - 'fundingReleasedAt' - 'fundingWaitUntil' - 'admissionRequestedAt') || jsonb_build_object('attempt', ${generation}::int)`,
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
      .for("update");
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
        : row.status === "paused" && row.failureCode === RUN_ASK_OUTCOME_WAIT
          ? { kind: "ask_outcome", dispatchError: row.dispatchError }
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
    const { kernelPass } = await import("~/server/db/kernel-schema");
    const [pass] = await getDb(tx)
      .select({
        token: kernelPass.claimToken,
        deadline: kernelPass.claimDeadline,
      })
      .from(kernelPass)
      .where(
        and(eq(kernelPass.name, RUN_EXECUTE_PASS), eq(kernelPass.key, runId)),
      )
      .for("update");
    if (params) {
      if (
        !currentRunClaim(params) ||
        mailboxDiscoveryProgress.parse(row.progress).attempt !== params.attempt
      )
        return false;
      await assertWorkflowEffect(tx);
    } else if (pass?.token && pass.deadline && pass.deadline > new Date()) {
      return false;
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
    if (!params) {
      const { cancelRunPass } = await import("./run-pass");
      if (hasRunActorBinding() && row.commitSeq !== null) {
        await cancelRunPass(tx, runId, { skipRunActor: true });
        await repositoryAfterCommit(tx, async () => {
          const stub = getRunStub(runId);
          if (!stub) return;
          await retryDoCall(() => stub.pause(HISTORICAL_MAIL_IMPORT_OFF), {
            maxAttempts: 2,
          }).catch(() => {
            // SILENT: alarm checks Neon Run status and parks if needed.
          });
        });
      } else {
        await cancelRunPass(tx, runId);
      }
    }
    // Parking a paused/woken historical Run (for example one promoted ahead of
    // a new-mail waiter parked on vacancy) also removes it from the queue, so
    // always release the mailbox admission vacancy.
    await releaseMailDiscoveryAdmission(tx, { ...mailbox, except: runId });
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
): Promise<Date | "vacancy" | null> {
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
          admissionPromotionAt: sql<string | null>`coalesce(
            (SELECT p.cursor->>${PASS_MEMBER_KEY}
              FROM "Pass" p WHERE p.name = ${RUN_EXECUTE_PASS} AND p.key = ${runTable.id}::text),
            CASE WHEN ${runTable.commitSeq} IS NOT NULL
              THEN ${runTable.progress}->>${PASS_MEMBER_KEY}
            END
          )`,
        })
        .from(runTable)
        .where(eq(runTable.id, runId))
        .for("update");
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
          status: "paused",
          failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
          dispatchError:
            conflict === "broad_busy"
              ? "Waiting for the broad mailbox crawl to release its slot"
              : "Mail discovery is queued for shared search capacity",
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
      if (conflict === "broad_busy") return "vacancy" as const;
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
    await fence(tx);
    await kernel.emitWrites(tx, write);
    await announceMailDiscoveryVacancy(tx, runId);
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
): Promise<Date | "vacancy" | null> {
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
              admissionPromotionAt: sql<string | null>`coalesce(
                (SELECT p.cursor->>${PASS_MEMBER_KEY}
                  FROM "Pass" p WHERE p.name = ${RUN_EXECUTE_PASS} AND p.key = ${runTable.id}::text),
                CASE WHEN ${runTable.commitSeq} IS NOT NULL
                  THEN ${runTable.progress}->>${PASS_MEMBER_KEY}
                END
              )`,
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
      if (mailOwner && (await historyDisabledForRun(tx, mailOwner.id))) {
        if (mailbox)
          await releaseMailDiscoveryAdmission(tx, {
            ...mailbox,
            except: runId,
          });
        return null;
      }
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
                : decision === "broad_busy"
                  ? "Waiting for the broad mailbox crawl to release its slot"
                  : "Mail discovery is queued for shared search capacity",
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
            ),
          )
          .returning({ id: runTable.id });
        if (!queued) return null;
        await assertWorkflowEffect(tx);
        if (decision === "broad_busy") return "vacancy" as const;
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

/**
 * Bounded stale-Run expiry page for maintenance's `runs` step, preserving
 * live-coordinator exemptions without running Pass reconciliation per page.
 */
export async function expireStaleRunsPageForMaintenance(
  db: Database,
  now = new Date(),
  options: { after?: { updatedAt: string; id: string } | null } = {},
) {
  const [
    { expireStaleRunsPage },
    { liveCoordinatorRuns },
    { liveHostedCoordinatorRunIds },
  ] = await Promise.all([
    import("~/server/domains/purchase-import/operations/run-review"),
    import("~/server/workflows/runs/run-pass"),
    import("~/server/workflows/catch-up"),
  ]);
  const [passLive, hostedLive] = await Promise.all([
    liveCoordinatorRuns(db),
    liveHostedCoordinatorRunIds(now),
  ]);
  return expireStaleRunsPage(db, now, {
    exempt: [...new Set([...passLive, ...hostedLive])],
    after: options.after,
  });
}
