import { MEMBER_CANCELLED_AI_WORK } from "@cubby/schemas/ai-evaluation";
import type { ExecutionWaitReason } from "@cubby/schemas/execution";
import type { RunId } from "@cubby/schemas/identifiers";
import {
  isExecutedRunPurpose,
  isStepRunPurpose,
  RUN_KINDS,
  sweepRunInput,
  type RunStepDeclaration,
} from "@cubby/schemas/run-fields";
import { runStepMeta } from "@cubby/schemas/run-step";
import type {
  RunStepCounts,
  RunStepError,
  RunStepInput,
  RunStepMeta,
} from "@cubby/schemas/run-step";

type JsonValue = RunStepInput["boundary"];

import type { Database } from "~/server/db";
import { measurePage, type PageWork } from "~/server/kernel/page-work";
import type { WorkflowRunParams } from "~/server/workflows/runs/contract";
import {
  currentRunExecution,
  isWorkflowInterrupted,
} from "~/server/workflows/runs/execution";
import {
  claimWorkflowRun,
  launchWorkflowRun,
  recordRunProgress,
} from "~/server/workflows/runs/lifecycle";

import {
  currentHostedStepState,
  type HostedStepStatePort,
} from "../repo/hosted-step-state";
import {
  ensureRunSteps,
  finishStepRunRow,
  isTerminalStep,
  listRunSteps,
  otherActiveRun,
  pauseStepRun,
  readStepRunOwner,
  recordRunStepPage,
  reopenRunStep,
  startRunStep,
  type RunStepRow,
  type StepRunOwner,
} from "../repo/run-step";
import { sampleRunWork, stepWorkSamples } from "../repo/work-progress";
import { stepDriversFor } from "./run-step-registry";

type RunRow = StepRunOwner;
type Tallies = Record<string, number>;

/** What one page of a step reported. Counts are this page's increments. */
export type StepPage =
  | {
      kind: "progress";
      delta?: Partial<Omit<RunStepCounts, "found">>;
      errors?: readonly RunStepError[];
      cursor?: unknown;
      meta?: Pick<RunStepMeta, "detail" | "retryRefs">;
      /** Running counts without a denominator (candidates, decisions). */
      tallies?: Tallies;
      /** Why inputs produced no result on this page (`no_candidate`). */
      reasons?: Tallies;
      /**
       * Whole-step tallies and reasons that replace the stored ones: a wait
       * step re-reads absolute evaluation states on every page.
       */
      absolute?: true;
      /** The current action when narrower than the declared one. */
      action?: string;
      /** An `estimate` step's provider-reported "about N". */
      estimate?: number | null;
      waitSeconds?: number;
      /** Nothing is left: the step ends, failed when it recorded failures. */
      done: boolean;
    }
  | {
      kind: "paused";
      reason: string;
      until: Date | null;
      waitReason?: ExecutionWaitReason;
      /** What the page finished before the pause, kept on the step. */
      delta?: Partial<Omit<RunStepCounts, "found">>;
      errors?: readonly RunStepError[];
      cursor?: unknown;
      tallies?: Tallies;
      reasons?: Tallies;
    };

type StepProgress = Extract<StepPage, { kind: "progress" }>;

/**
 * "Retry failed" pages a step's re-admitted refs in bounded slices, never
 * touching its population cursor; the step ends once every ref is consumed.
 * Undefined when the step has no retry to page.
 */
export async function pageRetryRefs(
  context: StepContext,
  limit: number,
  retry: (
    refs: readonly string[],
  ) => Promise<Omit<StepProgress, "kind" | "cursor" | "meta" | "done">>,
): Promise<StepPage | undefined> {
  const refs = context.step.meta?.retryRefs ?? [];
  if (!context.retrying && !refs.length) return undefined;
  const slice = refs.slice(0, limit);
  return {
    kind: "progress",
    ...(slice.length ? await retry(slice) : {}),
    meta: { retryRefs: refs.slice(slice.length) },
    done: slice.length === refs.length,
  };
}

export type StepContext = {
  db: Database;
  run: RunRow;
  step: RunStepRow;
  declaration: RunStepDeclaration;
  attempt: number;
  /** The first page after "Retry failed" reopened this step. */
  retrying: boolean;
  /** The population cutoff the step froze with its count; pagers apply it. */
  boundary: JsonValue | null;
};

/** One COUNT over the same predicate the pager walks, with the cutoff it pages under. */
export type StepCounter = (context: StepContext) => Promise<{
  total: number;
  boundary: JsonValue | null;
}>;

/** A page also records where its time went (`RunStep.meta.page`). */
type StepPageContext = StepContext & { work: PageWork };

export type StepDriver = {
  count?: StepCounter;
  /**
   * The step waits on its Run's Asks, which it links to the Run's Pass with
   * `awaitRunAsks`: an Answer brings the Pass forward, and a page's
   * `waitSeconds` stays the shortest time between pages.
   */
  awaitsAnswers?: true;
  page(context: StepPageContext): Promise<StepPage>;
};

/** The ordered declarations and drivers one Run pages; tests pass their own. */
export type StepPlan = readonly {
  declaration: RunStepDeclaration;
  driver: StepDriver;
}[];

/** A Sweep runs the declared steps of the families its input chose, in declared order. */
async function planForRun(
  owner: Pick<RunRow, "purpose" | "input">,
): Promise<StepPlan> {
  if (!isStepRunPurpose(owner.purpose) || !isExecutedRunPurpose(owner.purpose))
    throw new Error(`${owner.purpose} Runs are not executed by run.execute`);
  const families =
    owner.purpose === "sweep"
      ? new Set<string>(
          sweepRunInput
            .parse(owner.input)
            .families.map((entry) => entry.family),
        )
      : null;
  const drivers = await stepDriversFor(owner.purpose);
  const declarations: readonly RunStepDeclaration[] =
    RUN_KINDS[owner.purpose].steps;
  return declarations
    .filter(
      (declaration) =>
        !families || !declaration.family || families.has(declaration.family),
    )
    .flatMap((declaration) => {
      const driver = drivers[declaration.key];
      return driver ? [{ declaration, driver }] : [];
    });
}

/**
 * Initial recovery interval for a page with runnable Asks. Their settlement can wake it sooner.
 */
const ANSWER_WAIT_RECOVERY_SECONDS = 15 * 60;
/** Flush a lightweight page-count heartbeat to Neon every N empty DO-hosted cursor pages. */
const HOSTED_STEP_HEARTBEAT_PAGES = 10;

export type StepAdvance =
  | { kind: "continue"; waitSeconds?: number; awaitsAnswers?: true }
  | {
      kind: "paused";
      stepKey: string;
      reason: string;
      until: Date | null;
      waitReason?: ExecutionWaitReason;
    }
  | { kind: "finished" }
  | { kind: "lost" };

let progressSequence = 0;
/** Timeline events within one millisecond still keep their order. */
const stampOf = (attempt: number) => ({
  attempt,
  sequence: Date.now() * 1_000 + (progressSequence++ % 1_000),
});

const addTallies = (left: Tallies | undefined, right: Tallies | undefined) => {
  if (!right) return left;
  const sum = { ...left };
  for (const [key, value] of Object.entries(right))
    if (value) sum[key] = (sum[key] ?? 0) + value;
  return sum;
};

/** Only a frozen count is a denominator; estimates and tallies have no %/ETA. */
const denominatorOf = (step: RunStepRow) =>
  step.meta?.input?.mode === "count" ? step.found : null;

function stepWork(
  step: RunStepRow,
  declaration: RunStepDeclaration,
  counts: Omit<RunStepCounts, "found">,
  removed: number,
  started: number,
  finished: boolean,
  reset: boolean,
) {
  return sampleRunWork(
    stepWorkSamples(step),
    {
      phase: step.key,
      label: step.label,
      unit: declaration.unit,
      processed: counts.done + counts.skipped + counts.failed + removed,
      total: denominatorOf(step),
      failures: counts.failed,
    },
    {
      startedAt: new Date(started),
      activeMs: Math.max(1, Date.now() - started),
      sampledAt: new Date(),
      finished,
      reset,
      baselineProcessed: reset
        ? step.done + step.skipped + step.failed
        : undefined,
    },
  );
}

function remainingStepWaitSeconds(step: RunStepRow): number | null {
  const nextAt = step.meta?.capacityUntil
    ? Date.parse(step.meta.capacityUntil)
    : 0;
  return nextAt > Date.now()
    ? Math.max(1, Math.ceil((nextAt - Date.now()) / 1000))
    : null;
}

/**
 * Freezes a step's population once per step generation, before its first
 * page. Resume, retry and every read reuse the stored count.
 */
async function freezeStepInput(
  context: StepContext,
  driver: StepDriver,
): Promise<{ found: number; input: RunStepInput }> {
  const countedAt = new Date().toISOString();
  const { mode } = context.declaration.input;
  if (mode !== "count")
    return {
      found: 0,
      input: { mode, total: null, boundary: null, countedAt },
    };
  if (!driver.count)
    throw new Error(
      `Step ${context.declaration.key} declares count without one`,
    );
  const counted = await driver.count(context);
  return {
    found: counted.total,
    input: {
      mode,
      total: counted.total,
      boundary: counted.boundary,
      countedAt,
    },
  };
}

export async function advanceStepRun(
  db: Database,
  params: WorkflowRunParams,
  plan?: StepPlan,
  prefetchedOwner?: RunRow,
): Promise<StepAdvance> {
  let owner: RunRow | null;
  if (prefetchedOwner) {
    const execution = currentRunExecution();
    owner =
      execution &&
      execution.runId === params.runId &&
      execution.generation === params.attempt &&
      prefetchedOwner.status === "running" &&
      prefetchedOwner.deletedAt === null &&
      prefetchedOwner.retiredAt === null
        ? prefetchedOwner
        : null;
  } else {
    try {
      owner = await claimWorkflowRun(db, params);
    } catch (error) {
      if (isWorkflowInterrupted(error)) return { kind: "lost" };
      throw error;
    }
  }
  if (!owner || !isStepRunPurpose(owner.purpose)) return { kind: "lost" };
  const steps = plan ?? (await planForRun(owner));
  let rows = await listRunSteps(db, owner.id);
  const existingKeys = new Set(rows.map((step) => step.key));
  if (steps.some((entry) => !existingKeys.has(entry.declaration.key))) {
    await ensureRunSteps(
      db,
      owner.id,
      steps.map((entry) => entry.declaration),
    );
    rows = await listRunSteps(db, owner.id);
  }
  const next = rows.find((step) => !isTerminalStep(step.state));
  if (!next) {
    await finishStepRun(db, owner, rows, params.attempt);
    return { kind: "finished" };
  }
  const entry = steps.find((step) => step.declaration.key === next.key);
  if (!entry) {
    await recordRunStepPage(db, owner.id, next.key, {
      state: "failed",
      errors: [failure(`No driver runs step ${next.key}`)],
    });
    return { kind: "continue" };
  }
  const stamp = stampOf(params.attempt);
  const waitSeconds = remainingStepWaitSeconds(next);
  if (waitSeconds !== null)
    return {
      kind: "continue",
      waitSeconds,
      ...(entry.driver.awaitsAnswers && { awaitsAnswers: true }),
    };
  const hosted = currentHostedStepState();
  const hostedEntry = hosted?.readStepCursor(next.key) ?? null;
  const effectiveNext: RunStepRow = hostedEntry
    ? {
        ...next,
        cursor: hostedEntry.cursor,
        pages: next.pages + hostedEntry.pendingPages,
      }
    : next;
  // Retained failures can predate committed pages; reopening records their retry separately.
  const retrying =
    effectiveNext.state === "queued" &&
    (effectiveNext.pages > 0 || (effectiveNext.meta?.retriedFailures ?? 0) > 0);
  const context = (step: RunStepRow): StepContext => ({
    db,
    run: owner,
    step,
    declaration: entry.declaration,
    attempt: params.attempt,
    retrying,
    boundary: step.meta?.input?.boundary ?? null,
  });
  let step = effectiveNext;
  if (effectiveNext.state === "queued" || effectiveNext.state === "paused") {
    const frozen = effectiveNext.meta?.input
      ? null
      : await freezeStepInput(context(effectiveNext), entry.driver);
    const started = await startRunStep(db, owner.id, effectiveNext.key, frozen);
    if (!started) return { kind: "lost" };
    hosted?.writePause(null);
    step = hostedEntry
      ? {
          ...started,
          cursor: hostedEntry.cursor,
          pages: started.pages + hostedEntry.pendingPages,
        }
      : started;
    await recordRunProgress(
      db,
      owner.id,
      step.pages > 0 && !retrying ? "step_resumed" : "step_started",
      frozen?.input.mode === "count"
        ? `${step.label}: ${frozen.found} ${entry.declaration.unit}`
        : step.label,
      stamp,
    );
  }
  const started = Date.now();
  const { result: page, sample } = await measurePage((work) =>
    entry.driver.page({ ...context(step), work }),
  );
  const recorded = await recordStepPage(db, owner, step, {
    declaration: entry.declaration,
    page,
    sample,
    started,
    retrying,
    attempt: params.attempt,
    stamp,
  });
  // The page's wait is its floor; an Answer or the recovery deadline ends it.
  return recorded.kind === "continue" &&
    recorded.waitSeconds &&
    entry.driver.awaitsAnswers
    ? {
        kind: "continue",
        waitSeconds: ANSWER_WAIT_RECOVERY_SECONDS,
        awaitsAnswers: true,
      }
    : recorded;
}

function canDeferHostedStepPageWrite(
  page: StepPage,
  ending: boolean,
  needsSqlCursor: boolean,
  pendingPages: number,
): boolean {
  if (needsSqlCursor || ending || page.kind === "paused") return false;
  if (page.cursor === undefined) return false;
  if (pendingPages + 1 >= HOSTED_STEP_HEARTBEAT_PAGES) return false;
  const hasDelta =
    (page.delta?.done ?? 0) !== 0 ||
    (page.delta?.skipped ?? 0) !== 0 ||
    (page.delta?.failed ?? 0) !== 0;
  if (hasDelta || page.errors?.length) return false;
  const hasVisibleMeta =
    Boolean(page.tallies && Object.values(page.tallies).some(Boolean)) ||
    Boolean(page.reasons && Object.values(page.reasons).some(Boolean)) ||
    page.meta !== undefined ||
    page.action !== undefined ||
    page.estimate !== undefined ||
    Boolean(page.waitSeconds);
  return !hasVisibleMeta;
}

function syncHostedStepCursorAfterWrite(
  hosted: HostedStepStatePort,
  stepKey: string,
  page: StepPage,
  options: {
    ending: boolean;
    needsSqlCursor: boolean;
    nextCursor: unknown;
    pendingPages: number;
  },
): void {
  if (options.ending) {
    hosted.clearStepCursor(stepKey);
    hosted.writePause(null);
    return;
  }
  if (page.kind === "paused") {
    hosted.writeStepCursor(stepKey, {
      cursor: options.nextCursor,
      pendingPages: 0,
      dirty: false,
    });
    hosted.writePause({
      stepKey,
      reason: page.reason,
      untilMs: page.until?.getTime() ?? null,
      waitReason: page.waitReason,
    });
    return;
  }
  if (page.cursor !== undefined || options.pendingPages > 0) {
    hosted.writeStepCursor(stepKey, {
      cursor: page.cursor !== undefined ? page.cursor : options.nextCursor,
      pendingPages: 0,
      dirty: !options.needsSqlCursor,
    });
  }
}

function buildStepPageMeta(
  step: RunStepRow,
  counts: Omit<RunStepCounts, "found">,
  ending: boolean,
  input: {
    declaration: RunStepDeclaration;
    page: StepPage;
    sample: RunStepMeta["page"] | null;
    started: number;
    retrying: boolean;
  },
): RunStepMeta {
  const { page, started, retrying } = input;
  const elapsed = Date.now() - started;
  const absolute = page.kind === "progress" && page.absolute;
  let tallies = absolute
    ? page.tallies
    : addTallies(step.meta?.tallies, page.tallies);
  // Inputs that left eligibility after the count froze end as `removed`, so
  // a finished count step always accounts for its whole population.
  if (ending && denominatorOf(step) !== null) {
    const removed = Math.max(
      0,
      step.found -
        counts.done -
        counts.skipped -
        counts.failed -
        (tallies?.removed ?? 0),
    );
    if (removed) tallies = addTallies(tallies, { removed });
  }
  const meta: RunStepMeta = {
    ...(page.kind === "progress" && page.meta),
    ...(tallies && { tallies }),
    ...(page.reasons && {
      reasons: absolute
        ? page.reasons
        : addTallies(step.meta?.reasons, page.reasons),
    }),
    ...(page.kind === "progress" && { action: page.action ?? null }),
    ...(page.kind === "progress" &&
      page.estimate !== undefined &&
      step.meta?.input && {
        input: { ...step.meta.input, total: page.estimate },
      }),
    capacityUntil:
      page.kind === "progress" && page.waitSeconds
        ? new Date(Date.now() + page.waitSeconds * 1000).toISOString()
        : null,
    timing: {
      lastPageMs: elapsed,
      totalMs: (step.meta?.timing?.totalMs ?? 0) + elapsed,
    },
    ...(input.sample && { page: input.sample }),
    work: stepWork(
      step,
      input.declaration,
      counts,
      tallies?.removed ?? 0,
      started,
      ending,
      retrying,
    ),
  };
  if (meta.work)
    meta.work.current.activity =
      page.kind === "progress" && page.waitSeconds ? "capacity" : "publishing";
  return meta;
}

/** Folds one page into its step: counts, tallies, `removed`, meta and events. */
async function recordStepPage(
  db: Database,
  owner: RunRow,
  step: RunStepRow,
  input: {
    declaration: RunStepDeclaration;
    page: StepPage;
    sample: RunStepMeta["page"] | null;
    started: number;
    retrying: boolean;
    attempt: number;
    stamp: { attempt: number; sequence: number };
  },
): Promise<StepAdvance> {
  const { page, stamp } = input;
  const counts = {
    done: step.done + (page.delta?.done ?? 0),
    skipped: step.skipped + (page.delta?.skipped ?? 0),
    failed: step.failed + (page.delta?.failed ?? 0),
  };
  const ending = page.kind === "progress" && page.done;
  const hosted = currentHostedStepState();
  // Manual reconciliation sweeps read `RunStep.cursor` directly in `kernel/apply.ts` SQL.
  const needsSqlCursor =
    owner.purpose === "sweep" &&
    owner.trigger === "manual" &&
    step.key === "reconcile_records";
  const isPaused = page.kind === "paused";
  const pendingPages = hosted?.readStepCursor(step.key)?.pendingPages ?? 0;

  if (
    hosted &&
    canDeferHostedStepPageWrite(page, ending, needsSqlCursor, pendingPages)
  ) {
    hosted.writeStepCursor(step.key, {
      cursor: page.cursor,
      pendingPages: pendingPages + 1,
      dirty: true,
    });
    return { kind: "continue" };
  }

  const meta = buildStepPageMeta(step, counts, ending, input);
  const nextCursor = page.cursor !== undefined ? page.cursor : step.cursor;
  const shouldWriteCursorToNeon =
    !hosted || needsSqlCursor || ending || isPaused;
  const neonCursor = shouldWriteCursorToNeon
    ? page.cursor !== undefined
      ? page.cursor
      : pendingPages > 0 || ending || isPaused
        ? nextCursor
        : undefined
    : undefined;

  let written: boolean;
  try {
    written = await recordRunStepPage(db, owner.id, step.key, {
      ...(page.delta && { delta: page.delta }),
      ...(page.errors && { errors: page.errors }),
      ...(neonCursor !== undefined && { cursor: neonCursor }),
      meta,
      pageIncrement: 1 + pendingPages,
      ...(ending && { state: counts.failed > 0 ? "failed" : "done" }),
      ...(isPaused && {
        state: "paused",
        pausedReason: page.reason,
        pausedUntil: page.until,
      }),
      requireRunning: true,
    });
  } catch (error) {
    if (isWorkflowInterrupted(error)) return lostAfterPage(db, owner);
    throw error;
  }
  if (!written) return lostAfterPage(db, owner);

  if (hosted) {
    syncHostedStepCursorAfterWrite(hosted, step.key, page, {
      ending,
      needsSqlCursor,
      nextCursor,
      pendingPages,
    });
  }

  if (isPaused) {
    await pauseStep(db, owner, step, page.reason, page.until, input.attempt);
    return {
      kind: "paused",
      stepKey: step.key,
      reason: page.reason,
      until: page.until,
      waitReason: page.waitReason,
    };
  }
  if (ending) await stepEnded(db, owner, step, counts, stamp);
  return {
    kind: "continue",
    ...(page.waitSeconds && { waitSeconds: page.waitSeconds }),
  };
}

/**
 * A member cancelled the Run while a page ran: cancellation already stopped
 * the AI work it could see, so stop any this page admitted after it.
 */
async function lostAfterPage(
  db: Database,
  owner: RunRow,
): Promise<StepAdvance> {
  const now = await readStepRunOwner(db, owner.id);
  if (now?.status === "failed" && now.failureCode === "user_cancelled") {
    const { cancelRunAiWork } = await import("~/server/workflows/runs/control");
    await cancelRunAiWork(db, owner.id, MEMBER_CANCELLED_AI_WORK);
  }
  return { kind: "lost" };
}

const failure = (message: string, ref?: string): RunStepError => ({
  at: new Date().toISOString(),
  message,
  ...(ref && { ref }),
});

async function stepEnded(
  db: Database,
  owner: RunRow,
  step: RunStepRow,
  counts: Omit<RunStepCounts, "found">,
  stamp: { attempt: number; sequence: number },
) {
  const failures = counts.failed ? ` · ${counts.failed} failed` : "";
  const total = denominatorOf(step);
  await recordRunProgress(
    db,
    owner.id,
    counts.failed ? "step_failed" : "step_finished",
    `${step.label}: ${counts.done} done${total === null ? "" : ` of ${total}`}${failures}`,
    stamp,
  );
}

/**
 * A budget or authorization pause stops the whole Run as `paused_auth` /
 * `execution_limit`, matching AI-work Runs; the Job resumes it once the
 * window that paused it has ended.
 */
async function pauseStep(
  db: Database,
  owner: RunRow,
  step: RunStepRow,
  reason: string,
  until: Date | null,
  attempt: number,
) {
  const paused = await pauseStepRun(db, owner.id, attempt, reason);
  if (!paused) return;
  await recordRunProgress(
    db,
    owner.id,
    "paused",
    `${step.label}: ${reason}${until ? ` · resumes after ${until.toISOString()}` : ""}`,
    stampOf(attempt),
  );
}

async function finishStepRun(
  db: Database,
  owner: RunRow,
  steps: readonly RunStepRow[],
  attempt: number,
) {
  // A retired step (removed family) never ran, so it is neither work nor a counted step.
  const live = steps.filter(
    (step) => !runStepMeta.safeParse(step.meta).data?.retired,
  );
  const failed = live.filter((step) => step.state === "failed");
  const worked = live.some((step) => step.done + step.failed > 0);
  await recordRunProgress(
    db,
    owner.id,
    "finished",
    failed.length
      ? `Finished · ${failed.length} of ${live.length} steps with failures`
      : `Finished · ${live.length} steps`,
    { attempt, sequence: Number.MAX_SAFE_INTEGER },
  );
  await finishStepRunRow(db, owner.id, attempt, {
    failedLabels: failed.map((step) => step.label),
    routine: owner.trigger === "scheduled" && !worked,
  });
}

/**
 * "Retry failed" on one step: its failures become work again and the Run
 * relaunches from that step; earlier finished steps are not re-run.
 */
export async function retryRunStep(db: Database, runId: RunId, key: string) {
  const owner = await readStepRunOwner(db, runId);
  if (
    !owner ||
    !isStepRunPurpose(owner.purpose) ||
    !isExecutedRunPurpose(owner.purpose)
  )
    throw new Error("Only an executed step-ledger Run has steps to retry");
  if (owner.status === "running")
    throw new Error(
      "This Run is still running; retry its failures once it stops.",
    );
  if (owner.purpose === "sweep" && owner.failureCode === "user_cancelled") {
    const step = (await listRunSteps(db, runId)).find(
      (item) => item.key === key,
    );
    if (step && step.failed === 0)
      throw new Error(
        "Cancelled AI work stays stopped; use Retry run to explicitly restart member-cancelled work.",
      );
  }
  // One maintenance pass at a time (Run_one_active_maintenance).
  const active =
    owner.purpose === "maintenance"
      ? await otherActiveRun(db, owner.purpose, runId)
      : null;
  if (active)
    throw new Error(
      `Maintenance ${active} is still running or paused; retry this step once it ends.`,
    );
  // Retained keys can outlive their executors; refusal must preserve their failure ledger.
  if (!(await planForRun(owner)).some((entry) => entry.declaration.key === key))
    throw new Error(
      "This retained step has no current executor; its failures remain preserved.",
    );
  const reopened = await reopenRunStep(db, runId, key);
  if (!reopened) throw new Error("This step has no failures to retry");
  await launchWorkflowRun(db, { runId, purpose: owner.purpose });
  return reopened;
}
