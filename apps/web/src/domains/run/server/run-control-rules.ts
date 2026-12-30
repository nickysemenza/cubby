/**
 * The one rule for what a Run accepts. The control paths throw
 * `runControlRefusal`; the Run read builds `availableCommands` from the same
 * function, and `run.command` applies `runCommandRefusal` again inside its
 * write, so a command is offered exactly when the write takes it.
 */
import { agentImportRunPurpose } from "@cubby/schemas/import-run-agent";
import { HISTORICAL_MAIL_IMPORT_OFF_LABEL } from "@cubby/schemas/mailbox-research";
import type { RunCommand, RunCommandId } from "@cubby/schemas/run-commands";
import {
  isExecutedRunPurpose,
  isStepRunPurpose,
  type RunControlAction,
} from "@cubby/schemas/run-fields";
import { ENDED_RUN_STATUSES } from "@cubby/schemas/run-work-progress";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";

type RunControlRow = {
  purpose: string;
  status: string;
  failureCode: string | null;
  /** Any Run, deleted ones included, names this one as its predecessor. */
  hasSuccessor: boolean;
  /** An undeleted successor Run exists that can be opened. Defaults to `hasSuccessor`. */
  hasLiveSuccessor?: boolean;
  /**
   * Targets a retry would carry, when the caller loaded them; control counts
   * them again inside its transaction.
   */
  unresolvedTargets?: number;
  hasOwnedInputs?: boolean;
  /** A receipt Mail import its parent investigation manages. */
  receiptRepair?: boolean;
  coordinatorStarted?: boolean;
  retired?: boolean;
  /** Retention erased the input a Mail discovery would relaunch from. */
  inputErased?: boolean;
  /** A historical Mail discovery while historical import is off. */
  historyOff?: boolean;
  /** Its purpose still has a `run_step` executor. */
  hosted?: boolean;
};

/**
 * A funding-paused import an older coordinator stopped for review while its
 * targets were still pending. It is waiting for AI funding, not for review:
 * resume and the funding window both continue it. Retry and restart leave the
 * predecessor in `needs_review` with its `execution_limit` code, but its
 * unresolved targets then belong to the successor, so a predecessor with any
 * successor is never funding-resumable.
 */
const isFundingStoppedForReview = (row: RunControlRow) =>
  row.status === "needs_review" &&
  row.failureCode === "execution_limit" &&
  !row.hasSuccessor;

const AGENT_FINISHED: ReadonlySet<string> = new Set(ENDED_RUN_STATUSES);
/** Statuses an agent import retries from. */
const AGENT_RETRYABLE: ReadonlySet<string> = new Set(
  ENDED_RUN_STATUSES.filter((status) => status !== "dispatch_failed"),
);
const AGENT_RESUMABLE = new Set(["paused", "paused_auth", "paused_offline"]);
const DISPATCHABLE = new Set(["running", "dispatch_failed"]);
const ACTIVE = new Set<string>(ACTIVE_RUN_STATUSES);
const WORKFLOW_ACTIVE = new Set(["running", "paused", "paused_auth"]);

/** Its dispatch failed and no coordinator ever picked it up. */
const neverStarted = (row: RunControlRow) =>
  row.status === "dispatch_failed" && !row.coordinatorStarted;

/** Why a workflow Run cannot relaunch, whatever its status. */
function relaunchRefusal(row: RunControlRow): string | null {
  if (row.purpose === "ai_refresh")
    return "This Run has no current fields scope to resume";
  if (row.inputErased)
    return "This older mail discovery Run's input has been retired and cannot be retried in place. Start a new Gmail sync instead.";
  if (row.historyOff) return HISTORICAL_MAIL_IMPORT_OFF_LABEL;
  return row.hosted === false
    ? "Cubby no longer runs this kind of work, so this Run cannot continue."
    : null;
}

/** A Workflow executes these Runs; its control acts on the same Run. */
function workflowControlRefusal(
  verb: RunControlAction,
  row: RunControlRow,
): string | null {
  switch (verb) {
    case "pause":
      return (row.purpose === "mail_reclassify" || row.purpose === "sweep") &&
        row.status === "running"
        ? null
        : "Only running member-requested AI work can be paused";
    case "resume":
      return row.status === "paused" || row.status === "paused_auth"
        ? relaunchRefusal(row)
        : "Only paused AI work can be resumed";
    case "retry":
      return row.status === "failed" || row.status === "cancelled"
        ? relaunchRefusal(row)
        : `Only a failed or cancelled Run can be retried (${row.status})`;
    case "cancel":
      if (row.purpose === "ai_refresh") return relaunchRefusal(row);
      return WORKFLOW_ACTIVE.has(row.status)
        ? null
        : `Only active work can be cancelled (${row.status})`;
    default:
      return `A ${row.purpose} Run does not support ${verb.replaceAll("_", " ")}`;
  }
}

/** Why Run control refuses `verb` on this Run, or null when it proceeds. */
export function runControlRefusal(
  verb: RunControlAction,
  row: RunControlRow,
): string | null {
  if (row.purpose === "agent_work") return "This Run is retained as history.";
  if (row.purpose === "mail_search")
    return "Historical vendor-search Runs cannot execute again; start current research instead.";
  if (row.receiptRepair && verb !== "cancel")
    return "This receipt belongs to its initiating investigation. Control that Run instead.";
  if (verb === "wake_now" || verb === "retry_failed_slice")
    return row.status === "running" && !row.retired
      ? null
      : "This Run is no longer active";
  if (isExecutedRunPurpose(row.purpose))
    return workflowControlRefusal(verb, row);
  const coordinated = agentImportRunPurpose.safeParse(row.purpose).success;
  switch (verb) {
    case "pause":
      if (row.status !== "running")
        return `Purchase import run is fenced in ${row.status}`;
      // Only these can resume, so pausing any other Run would strand it.
      return coordinated ? null : "Only agent import runs can be paused";
    case "resume":
      if (!AGENT_RESUMABLE.has(row.status) && !isFundingStoppedForReview(row))
        return `Purchase import run is fenced in ${row.status}`;
      return coordinated ? null : "Only agent import runs can be resumed";
    case "cancel":
      return ACTIVE.has(row.status) || neverStarted(row)
        ? null
        : `Purchase import run is immutable in ${row.status}`;
    case "retry":
      if (!AGENT_RETRYABLE.has(row.status))
        return `Purchase import run is not terminal in ${row.status}`;
      // A retried Run answers with its live successor; a deleted successor
      // still transferred the work, so it must not be offered as a page to open.
      if (row.hasLiveSuccessor ?? row.hasSuccessor) return null;
      if (row.hasSuccessor)
        return "This Run's retry was deleted; start a new run instead.";
      if (!coordinated) return "Only agent import runs can be retried";
      return row.unresolvedTargets === 0
        ? "This Run has no unresolved targets to retry"
        : null;
    case "restart":
      if (!AGENT_FINISHED.has(row.status))
        return `Only a finished run can be started again (${row.status})`;
      if (row.hasOwnedInputs === false)
        return "This Run no longer holds any inputs. Check the current Run or discovery.";
      return coordinated ? null : "Only agent import runs can be started again";
    case "retry_dispatch":
      return coordinated &&
        DISPATCHABLE.has(row.status) &&
        !row.coordinatorStarted
        ? null
        : `Only an unacknowledged dispatch can be retried`;
  }
}

/** Who is asking, relative to one Run. */
type RunCommandAccess = {
  /** The login's own member party, or null when it has none. */
  member: boolean;
  /** The Run's purpose policy lets this member control it. */
  controls: boolean;
  /**
   * The Run has an agent this member may stop. It says nothing about reading
   * that agent's transcript, which stays with the member it acts for.
   */
  stopsAgent: boolean;
  /** A delegated Pi: its own Run, or another one. */
  pi: "own" | "other" | null;
};

export type RunCommandFacts = RunControlRow & {
  access: RunCommandAccess;
  /** A step waits on a timer or hold, or the Run went quiet. */
  waiting: boolean;
  failedSteps: number;
  /** Photos each command would carry that nothing can process. */
  blockedTargets: { retry: number; restart: number };
};

/** The control verb behind each command. Aborting an agent first cancels its Run. */
export const RUN_COMMAND_VERB = {
  resume: "resume",
  pause: "pause",
  wake_now: "wake_now",
  retry_failed_slice: "retry_failed_slice",
  retry_dispatch: "retry_dispatch",
  cancel: "cancel",
  abort_agent: "cancel",
  retry: "retry",
  restart: "restart",
} as const satisfies Record<RunCommandId, RunControlAction>;

function accessRefusal(
  id: RunCommandId,
  { member, controls, stopsAgent, pi }: RunCommandAccess,
): string | null {
  if (!member) return "This login is not linked to a member ledger party yet.";
  if (pi && id !== "cancel")
    return "This action requires the member's own session.";
  if (pi === "other") return "The Pi can cancel only its own Run.";
  if (!controls) return "Only the member this Run belongs to can control it";
  return id === "abort_agent" && !stopsAgent
    ? "Import Run does not belong to this member"
    : null;
}

/** Why this viewer cannot retry one step of the Run, or null when they can. */
export const runStepRetryRefusal = ({
  retired,
  access,
}: Pick<RunCommandFacts, "retired" | "access">): string | null =>
  accessRefusal("retry_failed_slice", access) ??
  (retired ? "This Run was retired and cannot run again." : null);

/** Why `run.command` refuses `id`, or null when it runs. */
export function runCommandRefusal(
  id: RunCommandId,
  facts: RunCommandFacts,
): string | null {
  const refusal =
    runControlRefusal(RUN_COMMAND_VERB[id], facts) ??
    accessRefusal(id, facts.access);
  if (refusal) return refusal;
  // Control accepts these on any live Run, where they would do nothing.
  if (id === "wake_now" && !(facts.hosted && facts.waiting))
    return "Nothing in this Run is waiting to be woken.";
  // A successor processes every photo it carries, so one blocks them all.
  if (
    (id === "restart" || (id === "retry" && !facts.hasSuccessor)) &&
    facts.blockedTargets[id] > 0
  )
    return "A photo in this Run was deleted or did not finish uploading, so its photos cannot be grouped again.";
  if (
    id === "retry_failed_slice" &&
    !(facts.hosted && isStepRunPurpose(facts.purpose) && facts.failedSteps > 0)
  )
    return "This Run has no failed steps to retry.";
  if (
    id === "abort_agent" &&
    (facts.receiptRepair ||
      neverStarted(facts) ||
      !agentImportRunPurpose.safeParse(facts.purpose).success)
  )
    return "This Run has no agent of its own to abort.";
  return null;
}

type RunCommandCopy = Omit<RunCommand, "id" | "revision">;

const COMMAND_COPY: Record<
  RunCommandId,
  (facts: RunCommandFacts) => RunCommandCopy
> = {
  resume: ({ failureCode }) => ({
    label: "Resume",
    description:
      failureCode === "execution_limit"
        ? "Resumes this paused Run. It pauses again if no AI funding source answers."
        : "Resumes this paused Run; queued work is admitted again from where it stopped.",
    tone: "primary",
    confirm: true,
  }),
  pause: () => ({
    label: "Pause",
    description: "Pauses this Run after its current step; Resume continues it.",
    tone: "outline",
    confirm: false,
  }),
  wake_now: () => ({
    label: "Wake now",
    description:
      "Wakes this Run's waiting work now; nothing already finished runs again.",
    tone: "outline",
    confirm: true,
  }),
  retry_failed_slice: ({ failedSteps }) => ({
    label: "Retry failed slice",
    description: `Wakes this Run to work on its ${failedSteps === 1 ? "failed step" : `${failedSteps} failed steps`} again; finished work is kept.`,
    tone: "outline",
    confirm: true,
  }),
  retry_dispatch: () => ({
    label: "Retry dispatch",
    description:
      "Re-dispatches this Run to the coordinator without erasing existing inputs.",
    tone: "primary",
    confirm: true,
  }),
  cancel: (facts) => ({
    label: "Stop run",
    description: neverStarted(facts)
      ? "Ends this Run for good before its coordinator starts. Finished writes stay recorded."
      : "Stops this Run after any in-flight tool settles. Already committed records remain intact.",
    tone: "destructive",
    confirm: true,
  }),
  abort_agent: () => ({
    label: "Abort agent",
    description:
      "Stops this Run and interrupts its live model turn immediately. The transcript stays intact.",
    tone: "destructive",
    confirm: true,
  }),
  retry: ({ purpose, hasSuccessor, hasLiveSuccessor }) => {
    const openExisting = hasLiveSuccessor ?? hasSuccessor;
    return {
      label: isExecutedRunPurpose(purpose)
        ? "Retry run"
        : openExisting
          ? "Open the retry"
          : purpose === "photo_inventory"
            ? "Retry unresolved photos"
            : "Retry unresolved",
      description: isExecutedRunPurpose(purpose)
        ? "Runs this same Run again from its saved progress."
        : openExisting
          ? "Opens the Run that already took over this one's work; it starts nothing."
          : "Starts a successor Run covering only unresolved targets from this Run.",
      tone: "outline",
      confirm: true,
    };
  },
  restart: ({ purpose, hasSuccessor }) => ({
    label: hasSuccessor ? "Start another run" : "Start new run",
    description:
      purpose === "photo_inventory"
        ? "Reuses these uploaded photos and existing image analysis in a new grouping Run."
        : "Starts a fresh Run with the same inputs; proposals and conversation do not carry over.",
    tone: "primary",
    confirm: true,
  }),
};

export const runCommandCopy = (id: RunCommandId, facts: RunCommandFacts) =>
  COMMAND_COPY[id](facts);
