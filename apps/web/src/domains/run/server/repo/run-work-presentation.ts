import type { ReportBlock, ReportSlot } from "@cubby/schemas/entity-report";
import type { RunCommand } from "@cubby/schemas/run-commands";
import {
  isStepRunPurpose,
  OWNED_AI_WORK_PURPOSES,
  type RunPurpose,
  type runStatus,
} from "@cubby/schemas/run-fields";
import type {
  RunFailureNotice,
  RunWorkHandoff,
  RunWorkNotice,
  RunWorkPresentation,
} from "@cubby/schemas/run-presentation";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import { sentenceCase } from "@cubby/schemas/values/text-case";
import type { z } from "zod";

type RunStatus = z.infer<typeof runStatus>;
const OWNED_AI_WORK_PURPOSE_SET = new Set<string>(OWNED_AI_WORK_PURPOSES);

const TERMINAL_STATUSES = new Set<string>([
  "completed",
  "failed",
  "cancelled",
  "dispatch_failed",
  "retried",
]);

const FAILED_STATUSES = new Set<string>([
  "failed",
  "dispatch_failed",
  "cancelled",
  "retried",
]);

const LIVE_STATUSES = new Set<string>(ACTIVE_RUN_STATUSES);

const FAILURE_CODE_LABELS: Record<string, string> = {
  agent_failed: "Agent stopped with an error",
  agent_aborted: "Agent was interrupted",
  dispatch_failed: "Could not start the agent",
  dispatch_aborted: "Dispatch was aborted",
  execution_limit: "AI funding limit reached",
  job_failed: "Background work failed",
  user_cancelled: "Stopped by member",
  run_cancelled: "Run cancelled",
  stale_run_reaped: "Stopped after timing out",
  auth_required: "Account needs re-authorization",
};

const STAGE_LABELS: Record<string, string> = {
  queued: "Queued",
  running: "Running",
  paused: "Paused",
  needs_review: "Needs review",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
  dispatch_failed: "Dispatch failed",
  retried: "Retried",
};

const TELEMETRY_SOURCE_LABELS: Record<string, string> = {
  run: "Run log",
  server: "Server log",
  mac: "Mac log",
};

const LOG_ACRONYMS = new Set(["AI", "URL", "HTTP", "API", "MCP", "ID"]);

const LIVE_PREFERRED_WORK_SLOTS: readonly ReportSlot[] = [
  "run.open-work",
  "run.live-progress",
  "run.import-progress-live",
  "run.steps",
  "run.import-stats",
  "run.import-purchases",
  "run.import-prepared-orders",
  "run.import-targets",
];

const ENDED_PREFERRED_WORK_SLOTS: readonly ReportSlot[] = [
  "run.open-work",
  "run.import-stats",
  "run.import-purchases",
  "run.import-prepared-orders",
  "run.import-targets",
  "run.import-progress-stopped",
  "run.steps",
  "run.live-progress",
];

/** Humanizes structured log source tags (`run` -> `Run log`). */
export function humanizeRunLogSource(raw: string): string {
  const trimmed = raw.trim();
  return TELEMETRY_SOURCE_LABELS[trimmed.toLowerCase()] ?? trimmed;
}

/** Humanizes dotted/underscored event names while preserving acronyms. */
export function humanizeRunLogEvent(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.includes(".") && !trimmed.includes("_")) return trimmed;
  const words = trimmed
    .replaceAll(".", " ")
    .replaceAll("_", " ")
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return trimmed;
  return words
    .map((word, index) => {
      const upper = word.toUpperCase();
      if (LOG_ACRONYMS.has(upper)) return upper;
      if (index === 0) {
        return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
      }
      return word.toLowerCase();
    })
    .join(" ");
}

/** Partitions commands: up to `barLimit` non-destructive in bar, rest + destructive in menu. */
export function partitionRunCommands(
  commands: readonly RunCommand[],
  barLimit = 3,
): { barIds: string[]; menuIds: string[] } {
  const barIds: string[] = [];
  const menuIds: string[] = [];
  for (const command of commands) {
    if (command.tone !== "destructive" && barIds.length < barLimit) {
      barIds.push(command.id);
    } else {
      menuIds.push(command.id);
    }
  }
  return { barIds, menuIds };
}

function buildRunFailureNotice(params: {
  failureCode?: string | null;
  dispatchError?: string | null;
}): RunFailureNotice | null {
  const code = params.failureCode?.trim() || null;
  const detail = params.dispatchError?.trim() || null;
  if (!code && !detail) return null;
  const title = code
    ? (FAILURE_CODE_LABELS[code] ?? sentenceCase(code))
    : "Run failed";
  return { title, detail };
}

export function orderedRunWorkSlots(
  declaredSlots: readonly ReportSlot[],
  isLive: boolean,
): ReportSlot[] {
  const filtered = declaredSlots.filter((slot) => slot !== "run.results");
  const preferred = isLive
    ? LIVE_PREFERRED_WORK_SLOTS
    : ENDED_PREFERRED_WORK_SLOTS;
  const declaredSet = new Set<ReportSlot>(filtered);
  const ordered = preferred.filter((slot) => declaredSet.has(slot));
  for (const slot of filtered) {
    if (!ordered.includes(slot)) ordered.push(slot);
  }
  return ordered;
}

interface RunWorkPresentationInput {
  purpose: RunPurpose;
  status: RunStatus;
  endedAt: string | null;
  failureCode?: string | null;
  dispatchError?: string | null;
  stateReason?: string | null;
  outcomeLine?: string | null;
  notes?: string | null;
  stall?: {
    title: string;
    reason: string | null;
    nextStep: string | null;
    commandIds: readonly string[];
  } | null;
  availableCommands?: readonly RunCommand[];
  declaredWorkSlots?: readonly ReportSlot[];
  /** For `photo_inventory` runs: whether any uploaded images or proposals exist. */
  hasPhotosOrProposals?: boolean | null;
}

function buildRunWorkNotices(
  input: RunWorkPresentationInput,
  failureNotice: RunFailureNotice | null,
): RunWorkNotice[] {
  const notices: RunWorkNotice[] = [];
  if (failureNotice) {
    notices.push({
      id: "run.failure",
      tone: "destructive",
      title: failureNotice.title,
      message: failureNotice.detail,
      footnote: null,
      commandIds: [],
    });
  }
  if (input.stall) {
    notices.push({
      id: "run.stall",
      tone: "warning",
      title: input.stall.title,
      message: input.stall.reason,
      footnote: input.stall.nextStep,
      commandIds: [...input.stall.commandIds],
    });
  }
  if (input.purpose === "purchase_repair" && input.status === "needs_review") {
    const trimmedReason = input.stateReason?.trim() || null;
    notices.push({
      id: "run.repair",
      tone: "warning",
      title: "Repair needs your input",
      message:
        trimmedReason ??
        "Review the staged evidence and answer the repair question on web.",
      footnote: null,
      commandIds: [],
      webHandoff: { label: "Open browser repair on web", section: "work" },
    });
  }
  return notices;
}

function buildRunWorkHandoffs(purpose: RunPurpose): RunWorkHandoff[] {
  const handoffs: RunWorkHandoff[] = [];
  if (OWNED_AI_WORK_PURPOSE_SET.has(purpose)) {
    handoffs.push({
      id: "run.evaluations",
      label: "Open evaluation progress on web",
      section: "work",
    });
  }
  if (isStepRunPurpose(purpose)) {
    handoffs.push({
      id: "run.decisions",
      label: "Open decisions on web",
      section: "work",
    });
  }
  return handoffs;
}

function resolveEmptyWorkOutcome(
  input: RunWorkPresentationInput,
  isEnded: boolean,
  isFailedOrStopped: boolean,
): string | null {
  if (!isEnded || isFailedOrStopped) return null;
  const outcome = input.outcomeLine?.trim();
  if (outcome) return outcome;
  const notes = input.notes?.trim();
  if (notes) return notes;
  return input.status === "completed"
    ? "Completed with no recorded changes."
    : null;
}

function buildRunWorkBlocks(
  notices: readonly RunWorkNotice[],
  emptyPhotoBatchMessage: string | null,
  emptyWorkOutcome: string | null,
): ReportBlock[] {
  const blocks: ReportBlock[] = notices.map((notice) => ({
    kind: "note",
    strong: true,
    tone: notice.tone,
    text: [notice.title, notice.message, notice.footnote]
      .filter(Boolean)
      .join(" — "),
  }));
  const fallback = emptyPhotoBatchMessage ?? emptyWorkOutcome;
  if (fallback) blocks.push({ kind: "note", tone: "muted", text: fallback });
  return blocks;
}

/**
 * Pure server builder replacing Swift's `RunWorkPresentation`,
 * `RunCommandPlacement`, and `RunTelemetryPresentation` rules.
 */
export function buildRunWorkPresentation(
  input: RunWorkPresentationInput,
): RunWorkPresentation {
  const isEnded = input.endedAt !== null || TERMINAL_STATUSES.has(input.status);
  const failureNotice = buildRunFailureNotice({
    failureCode: input.failureCode,
    dispatchError: input.dispatchError,
  });
  const isFailedOrStopped =
    FAILED_STATUSES.has(input.status) || failureNotice !== null;
  const isLive = LIVE_STATUSES.has(input.status) && !isEnded;
  const notices = buildRunWorkNotices(input, failureNotice);
  const isPhotoRun = input.purpose === "photo_inventory";
  const awaitsPhotoReview = isPhotoRun && (isFailedOrStopped || isEnded);
  const shouldShowPhotoProgress =
    isPhotoRun && (!awaitsPhotoReview || input.hasPhotosOrProposals === true);
  const emptyPhotoBatchMessage =
    awaitsPhotoReview && input.hasPhotosOrProposals === false
      ? "No photos have been uploaded for this batch."
      : null;
  const emptyWorkOutcome = resolveEmptyWorkOutcome(
    input,
    isEnded,
    isFailedOrStopped,
  );
  const defaultSlots: readonly ReportSlot[] =
    input.declaredWorkSlots ??
    (isLive ? LIVE_PREFERRED_WORK_SLOTS : ENDED_PREFERRED_WORK_SLOTS);

  return {
    isEnded,
    isFailedOrStopped,
    isLive,
    stageLabel: STAGE_LABELS[input.status] ?? sentenceCase(input.status),
    failureNotice,
    notices,
    handoffs: buildRunWorkHandoffs(input.purpose),
    orderedWorkSlots: orderedRunWorkSlots(defaultSlots, isLive),
    emptyWorkOutcome,
    emptyPhotoBatchMessage,
    shouldShowPhotoProgress,
    awaitsPhotoReview,
    commandPlacement: partitionRunCommands(input.availableCommands ?? []),
    blocks: buildRunWorkBlocks(
      notices,
      emptyPhotoBatchMessage,
      emptyWorkOutcome,
    ),
  };
}
