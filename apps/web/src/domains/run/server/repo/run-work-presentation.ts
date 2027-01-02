import type { ReportBlock, ReportSlot } from "@cubby/schemas/entity-report";
import type { RunCommand } from "@cubby/schemas/run-commands";
import {
  isStepRunPurpose,
  OWNED_AI_WORK_PURPOSES,
  runStatusLabel,
  type RunPurpose,
  type runStatus,
} from "@cubby/schemas/run-fields";
import type {
  RunFailureNotice,
  RunWorkHandoff,
  RunWorkNotice,
  RunWorkPresentation,
} from "@cubby/schemas/run-presentation";
import { ENDED_RUN_STATUSES } from "@cubby/schemas/run-work-progress";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import type { z } from "zod";

import { failureCodeTitle } from "~/domains/run/run-failure-label";

type RunStatus = z.infer<typeof runStatus>;

const OWNED_AI_WORK_PURPOSE_SET = new Set<string>(OWNED_AI_WORK_PURPOSES);
const ENDED_STATUSES = new Set<string>(ENDED_RUN_STATUSES);
const FAILED_STATUSES = new Set<string>([
  "failed",
  "dispatch_failed",
  "cancelled",
  "retried",
]);
const LIVE_STATUSES = new Set<string>(ACTIVE_RUN_STATUSES);

const TELEMETRY_SOURCE_LABELS: Record<string, string> = {
  run: "Run log",
  server: "Server log",
  mac: "Mac log",
};
const LOG_ACRONYMS = new Set(["AI", "URL", "HTTP", "API", "MCP", "ID"]);

const IMPORT_WORK_SLOTS: readonly ReportSlot[] = [
  "run.import-stats",
  "run.import-purchases",
  "run.import-prepared-orders",
  "run.import-targets",
];
const LIVE_PREFERRED_WORK_SLOTS: readonly ReportSlot[] = [
  "run.open-work",
  "run.live-progress",
  "run.import-progress-live",
  "run.steps",
  ...IMPORT_WORK_SLOTS,
];
const ENDED_PREFERRED_WORK_SLOTS: readonly ReportSlot[] = [
  "run.open-work",
  ...IMPORT_WORK_SLOTS,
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
  const words = trimmed.split(/[._\s]+/).filter(Boolean);
  if (words.length === 0) return trimmed;
  return words
    .map((word, index) => {
      const upper = word.toUpperCase();
      if (LOG_ACRONYMS.has(upper)) return upper;
      return index === 0
        ? word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
        : word.toLowerCase();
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
    (command.tone !== "destructive" && barIds.length < barLimit
      ? barIds
      : menuIds
    ).push(command.id);
  }
  return { barIds, menuIds };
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
  return [...ordered, ...filtered.filter((slot) => !ordered.includes(slot))];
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
    notices.push({
      id: "run.repair",
      tone: "warning",
      title: "Repair needs your input",
      message:
        input.stateReason?.trim() ||
        "Review the staged evidence and answer the repair question on web.",
      footnote: null,
      commandIds: [],
      webHandoff: { label: "Open browser repair on web", section: "work" },
    });
  }
  return notices;
}

function buildRunWorkHandoffs(purpose: RunPurpose): RunWorkHandoff[] {
  return [
    ...(OWNED_AI_WORK_PURPOSE_SET.has(purpose)
      ? [
          {
            id: "run.evaluations",
            label: "Open evaluation progress on web",
            section: "work" as const,
          },
        ]
      : []),
    ...(isStepRunPurpose(purpose)
      ? [
          {
            id: "run.decisions",
            label: "Open decisions on web",
            section: "work" as const,
          },
        ]
      : []),
  ];
}

function buildFailureNotice(
  input: Pick<RunWorkPresentationInput, "failureCode" | "dispatchError">,
): RunFailureNotice | null {
  const code = input.failureCode?.trim() || null;
  const detail = input.dispatchError?.trim() || null;
  return code || detail ? { title: failureCodeTitle(code), detail } : null;
}

function resolveEmptyWorkOutcome(
  input: RunWorkPresentationInput,
  isEnded: boolean,
  isFailedOrStopped: boolean,
): string | null {
  if (!isEnded || isFailedOrStopped) return null;
  const text = input.outcomeLine?.trim() || input.notes?.trim();
  if (text) return text;
  return input.status === "completed"
    ? "Completed with no recorded changes."
    : null;
}

function buildRunWorkBlocks(
  notices: readonly RunWorkNotice[],
  fallbackNote: string | null,
): ReportBlock[] {
  const blocks: ReportBlock[] = notices.map((n) => ({
    kind: "note",
    strong: true,
    tone: n.tone,
    text: [n.title, n.message, n.footnote].filter(Boolean).join(" — "),
  }));
  if (fallbackNote)
    blocks.push({ kind: "note", tone: "muted", text: fallbackNote });
  return blocks;
}

/**
 * Pure server builder replacing Swift's `RunWorkPresentation`,
 * `RunCommandPlacement`, and `RunTelemetryPresentation` rules.
 */
export function buildRunWorkPresentation(
  input: RunWorkPresentationInput,
): RunWorkPresentation {
  const isEnded = input.endedAt !== null || ENDED_STATUSES.has(input.status);
  const failureNotice = buildFailureNotice(input);
  const isFailedOrStopped =
    FAILED_STATUSES.has(input.status) || failureNotice !== null;
  const isLive = LIVE_STATUSES.has(input.status) && !isEnded;
  const notices = buildRunWorkNotices(input, failureNotice);
  const isPhotoRun = input.purpose === "photo_inventory";
  const awaitsPhotoReview = isPhotoRun && (isFailedOrStopped || isEnded);
  const emptyPhotoBatchMessage =
    awaitsPhotoReview && input.hasPhotosOrProposals === false
      ? "No photos have been uploaded for this batch."
      : null;
  const emptyWorkOutcome = resolveEmptyWorkOutcome(
    input,
    isEnded,
    isFailedOrStopped,
  );
  const defaultSlots =
    input.declaredWorkSlots ??
    (isLive ? LIVE_PREFERRED_WORK_SLOTS : ENDED_PREFERRED_WORK_SLOTS);

  return {
    isEnded,
    isFailedOrStopped,
    isLive,
    stageLabel: runStatusLabel(input.status),
    failureNotice,
    notices,
    handoffs: buildRunWorkHandoffs(input.purpose),
    orderedWorkSlots: orderedRunWorkSlots(defaultSlots, isLive),
    emptyWorkOutcome,
    emptyPhotoBatchMessage,
    shouldShowPhotoProgress:
      isPhotoRun && (!awaitsPhotoReview || input.hasPhotosOrProposals === true),
    awaitsPhotoReview,
    commandPlacement: partitionRunCommands(input.availableCommands ?? []),
    blocks: buildRunWorkBlocks(
      notices,
      emptyPhotoBatchMessage ?? emptyWorkOutcome,
    ),
  };
}
