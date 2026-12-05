import type { ExecutionWaitReason } from "@cubby/schemas/execution";
import { runEntityId, type RunId } from "@cubby/schemas/identifiers";
import { agentImportRunPurpose } from "@cubby/schemas/import-run-agent";
import {
  MAIL_DISCOVERY_ADMISSION_WAIT,
  mailboxDiscoveryProgress,
} from "@cubby/schemas/mailbox-research";
import { purchaseAgentEvent } from "@cubby/schemas/purchase-import";
import { RUN_ASK_OUTCOME_WAIT, RUN_KINDS } from "@cubby/schemas/run-fields";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { findErrorCause } from "~/lib/error-diagnostics";
import { findFundingWait } from "~/server/ai/budget";
import { GatewayProviderStopError } from "~/server/ai/gateway-egress-client";
import type { Database } from "~/server/db";
import { getDb, runAfterCommit } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { run } from "~/server/db/retained-tables";
import {
  readRun,
  writeRunningAttemptProgress,
} from "~/server/domains/run/repo/ai-work-state";
import { pendingFundingResumeAt } from "~/server/domains/run/repo/execution-context";
import {
  coordinatorPassSql,
  readRunPass,
  RUN_EXECUTE_PASS,
  runPassCursor,
  runWorkClass,
  type PassRunPurpose,
  type RunPassCursor,
} from "~/server/domains/run/repo/run-execution";
import {
  listRunSteps,
  scheduledSweepAhead,
  wakeNextScheduledSweep,
} from "~/server/domains/run/repo/run-step";
import {
  AskUnknownError,
  cancelWork,
  definePass,
  registerUnknownAskWait,
  runAnswerRecovery,
  startPass,
  type Claim,
  type PassResult,
} from "~/server/kernel/api";
import { promotedPassCursorSql } from "~/server/kernel/claim";
import { kernelSliceExpired } from "~/server/kernel/context";
import { classifyWorkFailure, type WorkFailure } from "~/server/kernel/failure";
/**
 * Run execution as a kernel Pass (ADR 0029 section 7): one `run.execute`
 * Pass per step-ledger or AI-work Run, keyed by the Run's id. The cursor
 * names the execution generation; the RunStep ledger and the Run row are the
 * checkpoint and `RunStep` keeps counts and reasons. A member's pause or
 * cancel cancels the Pass, and the Run's status fences every page through
 * `claimWorkflowRun`. Funding pauses and capacity waits are Pass
 * waits with their cause; an AI-work Run settles one Email a page and its
 * next page is due at once.
 */
import { memberRunIdSql } from "~/server/kernel/pass-timing";
import {
  PASS_TRANSIENT_FAILURES_PER_ATTEMPT,
  passRoutineSql,
} from "~/server/kernel/pass-timing";
import {
  quietHoursWaitCause,
  workAdmissionQuietHoursEnd,
} from "~/server/kernel/quiet-hours";
import { wakeAfterCommit } from "~/server/kernel/wake";
import { WorkSupersededError } from "~/server/kernel/work-errors";
import { retryDoCall } from "~/server/lib/do-retry";
import { call, leased, runEffect } from "~/server/lib/effect-runtime";
import {
  getProviderGateStub,
  getRunStub,
  hasRunActorBinding,
  isRunActorHostedPurpose,
} from "~/server/machinery/client";

import { runCoordinatorPage } from "./coordinator-page";
import { withWorkflowExecution } from "./execution";
import {
  announceMailDiscoveryVacancy,
  mailDiscoveryBackpressure,
  MailDiscoveryBackpressureError,
  parkHistoricalMailDiscovery,
  recheckRunningMailDiscoveryAdmission,
  releaseRoutineMailDiscovery,
  resumeClaimedWorkflowRun,
} from "./lifecycle";

/**
 * A scheduled Sweep behind another rechecks its turn this often; the one ahead
 * wakes it when it finishes, so this only covers one that stops otherwise.
 */

const fundingRelease = mailboxDiscoveryProgress.pick({
  fundingReleasedAt: true,
});
const nextMailPage = z.object({ phase: z.literal("list") });

const passTarget = (runId: string) => ({
  table: "Pass" as const,
  name: RUN_EXECUTE_PASS,
  atomicWrites: true,
  key: runId,
});

function waitForAskOutcome(
  runId: RunId,
  cursor: RunPassCursor,
  error: AskUnknownError,
): PassResult {
  const result: PassResult = {
    cursor,
    done: false,
    availableAt: null,
    async publish(tx) {
      const outcome = await registerUnknownAskWait(
        tx,
        error.inputHash,
        {
          runId,
          pass: passTarget(runId),
          record: { entity: "run", id: runId },
        },
        () =>
          writeRunningAttemptProgress(tx, runId, cursor.generation, {
            status: "paused",
            failureCode: RUN_ASK_OUTCOME_WAIT,
            dispatchError:
              "Waiting for you to settle an AI request with an unknown outcome",
          }),
      );
      if (outcome === "settled") {
        // The member or a late Answer already settled the Ask. Replay now.
        delete result.availableAt;
      }
      if (outcome === "stopped") result.done = true;
      if (outcome === "waiting" && cursor.purpose === "mail_discovery")
        await announceMailDiscoveryVacancy(tx, runId);
    },
  };
  return result;
}

/** The claim as workflow code sees it: a fence for open transactions and a pre-provider check. */
const passFence = (claim: Claim) => ({
  fence: (tx: Database) => claim.fence(tx),
  async check() {
    if (!(await claim.renew())) throw new WorkSupersededError();
  },
});

const waitResult = (
  cursor: RunPassCursor,
  until: Date,
  reason: ExecutionWaitReason,
): PassResult => ({
  cursor,
  done: false,
  availableAt: until,
  waitCause: reason === "ai_funding_window" ? "funding" : reason,
});

/** SQL true while this claim still holds the Run's Pass, for guarded Run writes. */
const passLive = (runId: string, token: string) =>
  sql<boolean>`EXISTS (SELECT 1 FROM "Pass" p WHERE p.name = ${RUN_EXECUTE_PASS}
    AND p.key = ${runId} AND p."claimToken" = ${token}::uuid
    AND p."claimDeadline" > now() AND p."cancelledAt" IS NULL)`;

/**
 * A step paused for member attention with no deadline holds the Run paused
 * with its reason until a member resumes it.
 */
async function holdForMember(
  claim: Claim,
  runId: RunId,
  reason: string | null,
) {
  await claim.fenced(async (tx) => {
    await getDb(tx)
      .update(run)
      .set({
        status: "paused",
        failureCode: null,
        ...(reason ? { dispatchError: reason } : {}),
      })
      .where(
        and(
          eq(run.id, runId),
          eq(run.status, "paused_auth"),
          eq(run.failureCode, "execution_limit"),
        ),
      );
  });
}

/**
 * Dynamic backlog-aware pacing between broad-mail pages: slows down when
 * pending `ScopeDirty` work grows so mail ingestion never outruns async
 * `emailState` and downstream kernel reconciliation.
 */
export async function advanceHostedMailDiscoveryPage(
  db: Database,
  params: { runId: RunId; attempt: number; purpose: "mail_discovery" },
  cursor: Parameters<
    typeof import("~/server/domains/purchase-import/operations/gmail/discovery").advanceMailDiscoveryPage
  >[2],
  options?: { signal?: AbortSignal },
) {
  const { advanceMailDiscoveryPage } =
    await import("~/server/domains/purchase-import/operations/gmail/discovery");
  return advanceMailDiscoveryPage(db, params, cursor, options);
}

export async function continueHostedMailDiscovery(
  db: Database,
  params: { runId: RunId; attempt: number; purpose: "mail_discovery" },
) {
  const { continueMailDiscovery } =
    await import("~/server/domains/purchase-import/operations/gmail/discovery");
  return continueMailDiscovery(db, params);
}

export async function advanceHostedStepRun(
  db: Database,
  params: { runId: RunId; attempt: number },
  liveOwner?: Awaited<ReturnType<typeof readRun>>,
) {
  const { advanceStepRun } =
    await import("~/server/domains/run/service/step-run");
  return advanceStepRun(db, params, undefined, liveOwner);
}

export async function advanceHostedReclassificationRun(
  db: Database,
  params: { runId: RunId; attempt: number },
) {
  const { advanceReclassificationRun } =
    await import("~/server/domains/purchase-import/service/gmail/reclassification-run");
  return advanceReclassificationRun(db, params);
}

export function computeBroadMailDelayMs(dirtyScopes: number): number {
  if (dirtyScopes >= 512) return 60_000;
  if (dirtyScopes >= 128) return 15_000;
  if (dirtyScopes >= 32) return 5_000;
  return 1_000;
}

async function broadMailPageDelayMs(db: Database): Promise<number> {
  const { rows } = await repositoryQueries(db).execute<{ count: number }>(sql`
    SELECT count(*)::int AS count FROM (
      SELECT 1 FROM "ScopeDirty" LIMIT 512
    ) backlog`);
  return computeBroadMailDelayMs(Number(rows[0]?.count ?? 0));
}

async function advance(
  db: Database,
  claim: Claim,
  cursor: RunPassCursor,
): Promise<PassResult> {
  const runId = runEntityId.parse(cursor.runId);
  const before = await readRun(db, runId);
  if (!before || before.purpose !== cursor.purpose)
    return { cursor, done: true };
  // RunDO-hosted Runs only park a relay Pass for unknown-Ask / funding wakes.
  // Forward the wake to the RunDO and retire the relay Pass.
  if (before.commitSeq !== null && hasRunActorBinding()) {
    const stub = getRunStub(before.id);
    if (stub) {
      const reason =
        before.status === "paused" &&
        before.failureCode === RUN_ASK_OUTCOME_WAIT
          ? "ask_outcome"
          : before.status === "paused_auth" &&
              before.failureCode === "execution_limit"
            ? "funding_ready"
            : "pass_relay";
      await retryDoCall(
        async () => {
          const state = await stub.wake(reason);
          if (
            state.status === "empty" &&
            (before.status === "running" ||
              before.status === "paused" ||
              before.status === "paused_auth") &&
            isRunActorHostedPurpose(before.purpose)
          ) {
            const {
              buildRunActorInput,
              startOrResumeRunActor,
              toRunActorTrigger,
            } = await import("./lifecycle");
            const attempt =
              typeof before.progress === "object" &&
              before.progress !== null &&
              "attempt" in before.progress &&
              typeof before.progress.attempt === "number" &&
              before.progress.attempt > 0
                ? before.progress.attempt
                : Math.max(1, cursor.generation);
            const memberRequested =
              (typeof before.progress === "object" &&
                before.progress !== null &&
                "memberRequestedAt" in before.progress &&
                before.progress.memberRequestedAt !== null &&
                before.progress.memberRequestedAt !== undefined) ||
              runWorkClass(before) === "immediate";
            await startOrResumeRunActor({
              runId: before.id,
              purpose: before.purpose,
              generation: attempt,
              trigger: toRunActorTrigger(before.trigger),
              memberRequested,
              commitSeqBase: before.commitSeq ?? 0,
              actorInput: buildRunActorInput(before),
              preferStart: true,
              reason,
            });
          }
        },
        { maxAttempts: 2 },
      ).catch(() => {
        // SILENT: RunDO backstop alarm or next wake covers delivery.
      });
    }
    return { cursor, done: true };
  }
  if (before.purpose === "shop_sync") {
    const { getShopAccountNamespace } = await import("~/server/cf-env");
    const { advanceShopSync } =
      await import("~/server/domains/shop/operations/sync");
    const account =
      before.ledgerPartyId &&
      getShopAccountNamespace()?.getByName(before.ledgerPartyId);
    if (!account) throw new Error("Shop storage is unavailable.");
    return advanceShopSync(claim, cursor, before, account, db);
  }
  const params = { runId, attempt: cursor.generation, purpose: before.purpose };
  if (cursor.purpose === "mail_discovery") {
    const { historyDisabledForRun } =
      await import("~/server/domains/purchase-import/repo/gmail/discovery-admission");
    if (
      (await historyDisabledForRun(db, runId)) &&
      (await parkHistoricalMailDiscovery(db, runId, params)) !== "enabled"
    ) {
      return {
        cursor,
        done: true,
        publish: async (tx) => {
          // An existing Run can observe the default-off setting before the
          // next mailbox check. Wake the same planner to park idle peers.
          const { mailboxDiscoveryPass } =
            await import("../purchase-discovery-pass");
          await startPass(tx, mailboxDiscoveryPass, { memberRequested: true });
        },
      };
    }
  }
  // A mail discovery Run denied admission waits on its mailbox, a plain
  // deadline: the Run's own reason names the queue, never provider capacity.
  const admissionWait = (at: Date | "vacancy" | null): PassResult | null =>
    at && {
      cursor,
      done: false,
      availableAt: at === "vacancy" ? null : at,
      ...(at !== "vacancy" &&
        workAdmissionQuietHoursEnd() && { waitForDaylight: true as const }),
    };
  if (
    before.status === "paused" &&
    before.failureCode === RUN_ASK_OUTCOME_WAIT
  ) {
    const wait = admissionWait(
      await resumeClaimedWorkflowRun(db, params, "ask_outcome"),
    );
    if (wait) return wait;
  }
  if (cursor.purpose === "mail_discovery") {
    const wait = admissionWait(
      before.status === "running"
        ? await recheckRunningMailDiscoveryAdmission(db, params)
        : before.status === "paused" &&
            before.failureCode === MAIL_DISCOVERY_ADMISSION_WAIT
          ? await resumeClaimedWorkflowRun(db, params, "mail_admission")
          : before.status === "failed" && before.failureCode === "job_failed"
            ? await resumeClaimedWorkflowRun(db, params)
            : null,
    );
    if (wait) return wait;
  }
  if (
    before.status === "paused_auth" &&
    before.failureCode === "execution_limit"
  ) {
    // Only the funding window's end or a funding release lifts this pause.
    const pending = await pendingFundingResumeAt(db, runId);
    if (
      pending &&
      !fundingRelease.safeParse(before.progress).data?.fundingReleasedAt
    )
      return waitResult(cursor, pending, "ai_funding_window");
    const wait = admissionWait(
      await resumeClaimedWorkflowRun(db, params, "funding_ready"),
    );
    if (wait) return wait;
  }
  if (cursor.purpose === "mail_discovery") {
    const page = await (
      await import("~/server/domains/purchase-import/operations/gmail/discovery")
    ).advanceMailDiscoveryPage(db, params, cursor.page ?? null, {
      signal: claim.signal,
    });
    return {
      cursor: { ...cursor, ...(page.cursor ? { page: page.cursor } : {}) },
      done: page.done,
      ...(cursor.broadMail &&
        nextMailPage.safeParse(page.cursor).success && {
          availableAt: new Date(Date.now() + (await broadMailPageDelayMs(db))),
        }),
    };
  }
  // SAFETY: the cursor was written by `startRunPass` for a Pass-executed kind.
  const purpose = cursor.purpose as PassRunPurpose;
  if (purpose === "sweep" && (await scheduledSweepAhead(db, runId)))
    return {
      cursor,
      done: false,
      availableAt: null,
      waitCause: "sweep_turn",
    };
  if (RUN_KINDS[purpose].execution === "steps") {
    const liveOwner =
      before.status === "running" &&
      before.deletedAt === null &&
      before.retiredAt === null
        ? before
        : undefined;
    return advanceSteps(db, claim, cursor, runId, params, liveOwner);
  }
  const pending = await (
    await import("~/server/domains/purchase-import/service/gmail/reclassification-run")
  ).advanceReclassificationRun(db, params);
  // A page settles its own Email, so the next one is due at once.
  return { cursor, done: !pending };
}

async function advanceSteps(
  db: Database,
  claim: Claim,
  cursor: RunPassCursor,
  runId: RunId,
  params: { runId: RunId; attempt: number },
  liveOwner?: Awaited<ReturnType<typeof readRun>>,
): Promise<PassResult> {
  const next = await (
    await import("~/server/domains/run/service/step-run")
  ).advanceStepRun(db, params, undefined, liveOwner);
  if (next.kind === "finished" || next.kind === "lost") {
    return { cursor, done: true };
  }
  if (next.kind === "paused") {
    const paused = (await listRunSteps(db, runId)).find(
      (step) => step.state === "paused",
    );
    // Only a stated reason names a cause; an unexplained timed pause is a
    // plain deadline, so Background Work never claims provider capacity.
    if (paused?.pausedUntil)
      return next.waitReason
        ? waitResult(cursor, paused.pausedUntil, next.waitReason)
        : { cursor, done: false, availableAt: paused.pausedUntil };
    await holdForMember(claim, runId, paused?.pausedReason ?? null);
    return { cursor, done: true };
  }
  const seconds = next.waitSeconds ?? 0;
  if (next.awaitsAnswers && seconds > 0) {
    const { availableAt, answerWait } = await runAnswerRecovery(
      db,
      passTarget(runId),
      seconds,
      cursor.answerWait,
    );
    return {
      cursor: { ...cursor, answerWait },
      done: false,
      availableAt,
      waitCause: "in_flight",
    };
  }
  delete cursor.answerWait;
  return {
    cursor,
    done: false,
    ...(seconds > 0 && { availableAt: new Date(Date.now() + seconds * 1000) }),
  };
}

/** A failure that spends this Pass's last attempt fails its Run promptly. */
async function reconcileIfLastAttempt(
  db: Database,
  runId: RunId,
  kind: WorkFailure["kind"],
) {
  if (kind !== "failed" && kind !== "isolated" && kind !== "transient") return;
  const pass = await readRunPass(db, runId);
  if (!pass || pass.attempts + 1 < pass.maxAttempts) return;
  if (
    kind === "transient" &&
    (pass.transientFailures + 1) % PASS_TRANSIENT_FAILURES_PER_ATTEMPT !== 0
  )
    return;
  // Reconcile exhaustion under the failed Run's admission class.
  const { passRoutineSql } = await import("~/server/kernel/pass-timing");
  const routine = await getDb(db).execute<{ routine: boolean }>(
    sql`SELECT ${passRoutineSql(sql`p`)} AS routine FROM "Pass" p
      WHERE p.name = ${RUN_EXECUTE_PASS} AND p.key = ${runId}`,
  );
  const { scheduleRunsReconcile } = await import("./reconcile-pass");
  await scheduleRunsReconcile(db, new Date(Date.now() + 5_000), {
    memberRequested: routine.rows[0]?.routine === false,
  });
}

/** A funding or provider stop is a wait with its cause, never a spent attempt. */
async function asWait(
  db: Database,
  claim: Claim,
  runId: RunId,
  error: unknown,
  cursor: RunPassCursor,
): Promise<PassResult | null> {
  const funding = findFundingWait(error);
  const provider = findErrorCause(
    error,
    (cause): cause is GatewayProviderStopError =>
      cause instanceof GatewayProviderStopError,
  );
  const wait = funding ?? provider;
  if (!wait) return null;
  // A provider stop names itself on the Run; a budget stop already paused it.
  if (provider && wait === provider)
    await claim.fenced(async (tx) => {
      await getDb(tx)
        .update(run)
        .set({
          dispatchError: error instanceof Error ? error.message : wait.message,
        })
        .where(and(eq(run.id, runId), eq(run.status, "running")));
    });
  // `pauseForFunding` committed the paused discovery without the mailbox
  // lock. The announcement reports its own failure, so the funding wait is
  // always returned and keeps its deadline.
  if (funding && cursor.purpose === "mail_discovery")
    await announceMailDiscoveryVacancy(db, runId);
  if (provider?.probe)
    return {
      cursor,
      done: false,
      availableAt: null,
      waitCause: provider.probe,
    };
  return waitResult(cursor, wait.until, wait.reason);
}

export const runExecutePass = definePass({
  name: RUN_EXECUTE_PASS,
  separateFromDrain: { cursorFlags: ["coordinator"] },
  untrackedDrainCursorFlags: ["broadMail"],
  claimLimit: {
    partition: "household.coordinator-pages",
    slots: 4,
    cursorFlag: "coordinator",
  },
  async afterFailure(tx, raw) {
    const cursor = runPassCursor.safeParse(raw).data;
    if (cursor?.purpose === "sweep")
      await wakeNextScheduledSweep(tx, runEntityId.parse(cursor.runId));
  },
  async run(db, raw, claim) {
    if (
      raw &&
      typeof raw === "object" &&
      "coordinator" in raw &&
      raw.coordinator === true
    ) {
      if (kernelSliceExpired() && !claim.startAfterSlice)
        return { cursor: raw, done: false };
      const page = await runCoordinatorPage(db, raw, claim);
      if (page.done) {
        const publish = page.publish;
        page.publish = async (tx) => {
          await publish?.(tx);
          const { requestHostedTurnRetirement } =
            await import("~/server/domains/run/repo/run-work-retirement");
          await requestHostedTurnRetirement(
            tx,
            claim.workClass === "immediate",
          );
        };
      }
      return page;
    }
    const cursor = runPassCursor.parse(raw);
    const runId = runEntityId.parse(cursor.runId);
    const handoff = (result: PassResult) => {
      if (
        cursor.purpose === "sweep" &&
        result.waitCause !== "sweep_turn" &&
        (result.done || result.availableAt !== undefined)
      ) {
        const publish = result.publish;
        result.publish = async (tx) => {
          await publish?.(tx);
          await wakeNextScheduledSweep(tx, runId);
        };
      }
      return result;
    };
    const started = performance.now();
    return runEffect(
      leased(
        30_000,
        call(() => claim.renew()),
        call(async (): Promise<PassResult> => {
          try {
            const withExecution = <T>(work: () => Promise<T>) =>
              withWorkflowExecution(
                {
                  runId,
                  attempt: cursor.generation,
                  database: db,
                  recovered: true,
                  claim: passFence(claim),
                  live: passLive(runId, claim.token),
                },
                work,
              );
            const result = await withExecution(() =>
              advance(db, claim, cursor).catch(
                async (error: unknown): Promise<PassResult> => {
                  const deferred =
                    cursor.purpose === "mail_discovery"
                      ? mailDiscoveryBackpressure(error)
                      : undefined;
                  if (!(deferred instanceof MailDiscoveryBackpressureError))
                    throw error;
                  const yielded = await releaseRoutineMailDiscovery(
                    db,
                    { runId, attempt: cursor.generation },
                    deferred,
                    cursor.broadMail,
                  ).catch(() => {
                    // SILENT: if the release transaction cannot commit, retry in place.
                    return null;
                  });
                  if (yielded === "failed") return { cursor, done: true };
                  if (cursor.broadMail && deferred.connectionLost)
                    return {
                      cursor,
                      done: false,
                      availableAt: yielded ?? deferred.until,
                    };
                  return yielded && deferred.connectionLost
                    ? { cursor, done: false, availableAt: yielded }
                    : waitResult(
                        cursor,
                        yielded ?? deferred.until,
                        "provider_capacity",
                      );
                },
              ),
            ).catch((error: unknown) => {
              const ask = findErrorCause(
                error,
                (cause): cause is AskUnknownError =>
                  cause instanceof AskUnknownError,
              );
              if (!ask) throw error;
              return waitForAskOutcome(runId, cursor, ask);
            });
            const publish = result.publish;
            if (publish)
              result.publish = (tx) => withExecution(() => publish(tx));
            handoff(result);
            if (!result.waitCause && result.availableAt === undefined) {
              return {
                ...result,
                durationSample: {
                  ms: Math.max(1, performance.now() - started),
                  at: new Date().toISOString(),
                },
              };
            }
            return result;
          } catch (error) {
            const wait = await asWait(db, claim, runId, error, cursor);
            if (wait) return handoff(wait);
            const failure = classifyWorkFailure(
              mailDiscoveryBackpressure(error) ?? error,
            );
            if (failure.kind === "paused")
              return handoff({ cursor, done: true });
            if (failure.kind === "deferred" && failure.probe) throw error;
            if (failure.kind === "deferred")
              return handoff(waitResult(cursor, failure.until, failure.reason));
            await reconcileIfLastAttempt(db, runId, failure.kind);
            throw error;
          }
        }),
      ),
    );
  },
});

type StepStart = {
  runId: RunId;
  purpose: PassRunPurpose;
  generation: number;
  restart: boolean;
  /** An explicit launch, resume or retry: run now even when the Run is routine. */
  memberRequested?: boolean;
};

type CoordinatorStart = {
  runId: RunId;
  /** The `start_or_resume` event of the Run's current `dispatchEventId`. */
  coordinator: { eventId: string; purpose: string };
  /** The Run inherits a member's request: its Pass runs during quiet hours. */
  memberRequested?: boolean;
};

const EVENT_QUEUE = "events";

/**
 * Start or bring forward a Run's Pass. A live step Pass keeps its cursor and
 * generation and preserves transient backoff; a finished, cancelled or
 * exhausted one restarts at `generation`.
 *
 * A coordinator start appends its event to the Pass's queue (deduplicated),
 * revives a finished or cancelled Pass with only that event, and resets its
 * attempts. Kernel `startPass` keeps a live cursor and attempts, so this arm
 * writes the Pass row itself. The caller writes `dispatchEventId` in the same
 * transaction, which fences the consumer's admission.
 */
export async function startRunPass(
  db: Database,
  input: StepStart | CoordinatorStart,
) {
  if ("coordinator" in input) return startCoordinatorPass(db, input);
  const target = passTarget(input.runId);
  const [mailbox] =
    input.purpose === "mail_discovery"
      ? await getDb(db)
          .select({
            mode: sql<
              string | null
            >`${run.progress}->'discoveryScope'->>'mode'`,
          })
          .from(run)
          .where(eq(run.id, input.runId))
          .limit(1)
      : [];
  // An exhausted Pass is still pending to `startPass`; cancelling first makes it restart fresh.
  if (input.restart) await cancelWork(db, target);
  await startPass(db, runExecutePass, {
    key: input.runId,
    runId: input.runId,
    cursor: {
      runId: input.runId,
      purpose: input.purpose,
      generation: input.generation,
      ...(mailbox?.mode === "broad" && { broadMail: true }),
    },
    memberRequested: input.memberRequested,
  });
}

async function startCoordinatorPass(db: Database, input: CoordinatorStart) {
  const event = purchaseAgentEvent.parse({
    version: 1,
    runId: input.runId,
    purpose: agentImportRunPurpose.parse(input.coordinator.purpose),
    eventId: input.coordinator.eventId,
    generation: input.coordinator.eventId,
    type: "start_or_resume",
  });
  const memberRequested = input.memberRequested ?? false;
  const promote = (cursor: SQL) =>
    memberRequested ? promotedPassCursorSql(cursor) : cursor;
  // An automatic start waits for drain admission; a member's runs now.
  const started = await repositoryQueries(db).execute<{
    automatic: boolean;
  }>(sql`INSERT INTO "Pass" (name, key, "runId", "admittedAt","waitCause", cursor)
    VALUES (${RUN_EXECUTE_PASS}, ${event.runId}, ${event.runId}::uuid, CASE WHEN ${memberRequested} THEN now() END,
      ${quietHoursWaitCause(sql`now()::timestamp`, sql`NOT ${memberRequested} AND NOT ${memberRunIdSql(sql`${event.runId}::uuid`)}`)},
      ${promote(sql`${JSON.stringify({ coordinator: true, runId: event.runId, events: [event] })}::jsonb`)})
    ON CONFLICT (name, key) DO UPDATE SET
      "admittedAt" = coalesce(excluded."admittedAt", CASE WHEN "Pass"."doneAt" IS NULL AND "Pass"."cancelledAt" IS NULL THEN "Pass"."admittedAt" END),
      cursor = ${promote(sql`coalesce("Pass".cursor, '{}'::jsonb)`)} || jsonb_build_object('runId', excluded.key, ${EVENT_QUEUE}::text,
        CASE WHEN "Pass"."doneAt" IS NOT NULL OR "Pass"."cancelledAt" IS NOT NULL THEN excluded.cursor->${EVENT_QUEUE}::text
          WHEN coalesce("Pass".cursor->${EVENT_QUEUE}::text, '[]'::jsonb) @> (excluded.cursor->${EVENT_QUEUE}::text) THEN "Pass".cursor->${EVENT_QUEUE}::text
          ELSE coalesce("Pass".cursor->${EVENT_QUEUE}::text, '[]'::jsonb) || (excluded.cursor->${EVENT_QUEUE}::text) END),
      "claimToken" = CASE WHEN "Pass"."cancelledAt" IS NOT NULL THEN NULL ELSE "Pass"."claimToken" END,
      "claimDeadline" = CASE WHEN "Pass"."cancelledAt" IS NOT NULL THEN NULL ELSE "Pass"."claimDeadline" END,
      "doneAt" = NULL, "cancelledAt" = NULL, "availableAt" = now(), attempts = 0, "transientFailures" = 0,
      "waitCause" = CASE WHEN "Pass"."admittedAt" IS NULL OR "Pass"."doneAt" IS NOT NULL OR "Pass"."cancelledAt" IS NOT NULL THEN excluded."waitCause" END, "wakeVersion" = "Pass"."wakeVersion" + 1, "updatedAt" = now() RETURNING ${passRoutineSql(sql`"Pass"`)} AS automatic`);
  await runAfterCommit(db, (committed) =>
    wakeAfterCommit(committed, { routine: started.rows[0]!.automatic }),
  );
}

/** Runs with owed or claimed coordinator work are alive even before their first progress write. */
export async function liveCoordinatorRuns(db: Database): Promise<string[]> {
  const result = await repositoryQueries(db).execute<{ runId: string }>(
    sql`SELECT "runId" FROM "Pass" p WHERE name = ${RUN_EXECUTE_PASS} AND ${coordinatorPassSql(sql`p`)} AND "doneAt" IS NULL AND "cancelledAt" IS NULL AND attempts < "maxAttempts" AND "runId" IS NOT NULL`,
  );
  return result.rows.map((row) => row.runId);
}

/** Stop a Run's Pass (and RunDO host / provider gate waiter); a live page stops at its next fence. */
export async function cancelRunPass(
  db: Database,
  runId: string,
  options?: { generation?: number; reason?: string; skipRunActor?: boolean },
) {
  await cancelWork(db, passTarget(runId));
  const parsed = runEntityId.safeParse(runId);
  if (!parsed.success) return;
  const [owner] = await getDb(db)
    .select({
      purpose: run.purpose,
      party: run.ledgerPartyId,
      actorUserId: run.actorUserId,
      commitSeq: run.commitSeq,
    })
    .from(run)
    .where(eq(run.id, parsed.data))
    .limit(1);
  if (!owner) return;
  const shouldCancelActor =
    !options?.skipRunActor &&
    hasRunActorBinding() &&
    (isRunActorHostedPurpose(owner.purpose) || owner.commitSeq !== null);
  const cancelExternal = async () => {
    if (shouldCancelActor) {
      const stub = getRunStub(runId);
      if (stub) {
        await retryDoCall(
          () =>
            stub.cancel({
              generation: options?.generation,
              reason: options?.reason ?? "cancelled",
            }),
          { maxAttempts: 2 },
        ).catch(() => {
          // SILENT: DO cleanup is best-effort; alarm sees the cancelled Run.
        });
      }
    }
    if (
      (owner.purpose === "mail_discovery" ||
        owner.purpose === "mail_reclassify") &&
      owner.actorUserId
    ) {
      const gate = getProviderGateStub(`gmail:${owner.actorUserId}`);
      if (gate) {
        await gate.cancelWaiter(runId).catch(() => {
          // SILENT: Gate waiter cleanup is best-effort.
        });
      }
    }
    if (owner.purpose === "shop_sync" && owner.party) {
      const { getShopAccountNamespace } = await import("~/server/cf-env");
      await getShopAccountNamespace()
        ?.getByName(owner.party)
        .cancelPendingFetch(runId)
        .catch(() => {
          // SILENT: DO cleanup is best-effort; an alarm wake sees the cancelled Run.
        });
    }
  };
  await runAfterCommit(db, cancelExternal);
}
