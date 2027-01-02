import { z } from "zod";

import {
  optionPhase,
  type EntityPhase,
} from "./entity-definitions/definition/primitives";
import { kernelStageLabel } from "./field-envelope-presentation";
import {
  recordStage as kernelStage,
  type RecordStage as KernelStage,
} from "./field-provenance";

const recordStateRole = z
  .enum([
    "needs_you",
    "stalled",
    "stuck",
    "working",
    "waiting",
    "paused",
    "done",
    "ended",
  ])
  .meta({ id: "RecordStateRole" });
type RecordStateRole = z.infer<typeof recordStateRole>;

const recordStateTone = z
  .enum(["positive", "warning", "destructive", "muted", "neutral"])
  .meta({ id: "RecordStateTone" });
type RecordStateTone = z.infer<typeof recordStateTone>;

/**
 * Server-computed record state presentation (badge label, role, tone, trailing
 * reason/wait text, and live job summary). Clients render these fields directly
 * instead of re-deriving state roles or label stripping locally.
 */
export const recordStatePresentation = z
  .object({
    value: z.string(),
    label: z.string(),
    phase: z.enum(["needs", "active", "finished"]),
    role: recordStateRole,
    tone: recordStateTone,
    /** Filled pill treatment for attention/failure stages (needs_you, stalled, stuck). */
    filled: z.boolean(),
    /** Muted text after the label (declared reason, else wait label stripped of label prefix). */
    trailing: z.string().nullable(),
    /** Live Job breakdown for the detail header ("36 backing off · 1 in progress"). */
    jobs: z.string().nullable(),
    stalled: z.boolean(),
    /** Optional summary sentence ("Label · trailing") for screen readers & tooltips. */
    summary: z.string(),
  })
  .meta({ id: "RecordStatePresentation" });
export type RecordStatePresentation = z.infer<typeof recordStatePresentation>;

const progressUnitState = z
  .enum(["done", "active", "failed", "stalled", "queued"])
  .meta({ id: "ProgressUnitState" });
type ProgressUnitState = z.infer<typeof progressUnitState>;

const progressTrack = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("segments"),
    segments: z.array(
      z.object({
        state: progressUnitState,
        label: z.string().nullable(),
      }),
    ),
  }),
  z.object({
    kind: z.literal("bar"),
    runs: z.array(
      z.object({
        state: progressUnitState,
        fraction: z.number(),
      }),
    ),
  }),
  z.object({ kind: z.literal("indeterminate") }),
]);

/** Server-computed progress bar/segment track and label matching `ProgressValue`. */
export const progressPresentation = z
  .object({
    done: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    active: z.number().int().nonnegative(),
    stalled: z.number().int().nonnegative(),
    queued: z.number().int().nonnegative(),
    total: z.number().int().nonnegative().nullable(),
    unit: z.string(),
    label: z.string(),
    track: progressTrack,
  })
  .meta({ id: "ProgressPresentation" });
export type ProgressPresentation = z.infer<typeof progressPresentation>;

const PROGRESS_SEGMENT_LIMIT = 12;

export function computeRecordStateRole(params: {
  phase: EntityPhase;
  stage?: KernelStage;
  stalled?: boolean;
  waitReason?: string | null;
}): RecordStateRole {
  if (params.stalled) return "stalled";
  const declared: RecordStateRole =
    params.stage ??
    (params.phase === "needs"
      ? "needs_you"
      : params.phase === "finished"
        ? "ended"
        : "working");
  if (declared !== "working" && declared !== "waiting") return declared;
  if (params.waitReason === "paused") return "paused";
  if (params.waitReason && params.waitReason !== "in_progress")
    return "waiting";
  return declared;
}

function recordStateToneForRole(role: RecordStateRole): RecordStateTone {
  switch (role) {
    case "needs_you":
    case "stalled":
      return "warning";
    case "stuck":
      return "destructive";
    case "done":
      return "positive";
    case "waiting":
    case "paused":
    case "ended":
      return "muted";
    case "working":
      return "neutral";
  }
}

function stripLeadingLabel(text: string, label: string): string {
  const prefix = `${label} · `;
  return text.toLowerCase().startsWith(prefix.toLowerCase())
    ? text.slice(prefix.length)
    : text;
}

export function computeRecordState(params: {
  option: {
    value: string;
    label: string;
    phase?: EntityPhase;
    stage?: KernelStage;
    closed?: true;
  };
  phase?: EntityPhase;
  reason?: string | null;
  waitReason?: string | null;
  waitLabel?: string | null;
  jobs?: string | null;
  stalled?: boolean;
}): RecordStatePresentation {
  const phase = params.phase ?? optionPhase(params.option);
  const stalled = params.stalled === true;
  const role = computeRecordStateRole({
    phase,
    stage: params.option.stage,
    stalled,
    waitReason: params.waitReason,
  });
  const label = stalled ? kernelStageLabel("stuck") : params.option.label;
  const cleanReason = params.reason?.trim() || null;
  const cleanWait = params.waitLabel?.trim() || null;
  const trailing =
    cleanReason ??
    (cleanWait ? stripLeadingLabel(cleanWait, params.option.label) : null);
  const jobs = params.jobs?.trim() || null;
  const filled = role === "needs_you" || role === "stalled" || role === "stuck";
  return {
    value: params.option.value,
    label,
    phase,
    role,
    tone: recordStateToneForRole(role),
    filled,
    trailing,
    jobs,
    stalled,
    summary: trailing ? `${label} · ${trailing}` : label,
  };
}

export const rawProgressValueSchema = z.object({
  done: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative().default(0),
  active: z.number().int().nonnegative().default(0),
  stalled: z.number().int().nonnegative().default(0),
  queued: z.number().int().nonnegative().default(0),
  total: z.number().int().nonnegative().nullable(),
  unit: z.string(),
  parts: z
    .array(
      z.object({
        label: z.string(),
        state: progressUnitState,
      }),
    )
    .optional(),
});

export function computeProgressPresentation(
  input: z.infer<typeof rawProgressValueSchema>,
): ProgressPresentation {
  const { done, failed, active, stalled, queued, total, unit, parts } = input;
  const label =
    total === null
      ? `${done.toLocaleString("en-US")} ${unit}`
      : `${done.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} ${unit}`;

  let track: z.infer<typeof progressTrack>;
  if (total === null) {
    track = { kind: "indeterminate" };
  } else if (total <= PROGRESS_SEGMENT_LIMIT) {
    if (parts) {
      track = {
        kind: "segments",
        segments: parts.map((part) => ({
          state: part.state,
          label: part.label,
        })),
      };
    } else {
      const segments: Array<{
        state: ProgressUnitState;
        label: string | null;
      }> = [];
      const counts: Array<readonly [ProgressUnitState, number]> = [
        ["done", done],
        ["failed", failed],
        ["active", active],
        ["stalled", stalled],
        ["queued", total],
      ];
      for (const [state, count] of counts) {
        const take = Math.max(0, Math.min(count, total - segments.length));
        for (let i = 0; i < take; i++) {
          segments.push({ state, label: null });
        }
      }
      track = { kind: "segments", segments };
    }
  } else {
    const counts: Array<readonly [ProgressUnitState, number]> = [
      ["done", done],
      ["failed", failed],
      ["active", active],
      ["stalled", stalled],
      ["queued", queued],
    ];
    track = {
      kind: "bar",
      runs: counts
        .filter(([, count]) => count > 0)
        .map(([state, count]) => ({ state, fraction: count / total })),
    };
  }

  return { done, failed, active, stalled, queued, total, unit, label, track };
}

export const declaredStateOptionSchema = z.object({
  value: z.string(),
  label: z.string(),
  phase: z.enum(["needs", "active", "finished"]).optional(),
  stage: kernelStage.optional(),
  closed: z.literal(true).optional(),
});
