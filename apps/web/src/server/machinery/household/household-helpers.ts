import type { DurableObjectState } from "@cloudflare/workers-types";
import {
  kernelJson,
  kernelWaitCause,
  type KernelJson,
  type KernelWaitCause,
} from "@cubby/schemas/kernel/machinery";
import {
  activeRunStatus,
  type ActiveRunSummary,
} from "@cubby/schemas/provider-gate";
import type { DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { z } from "zod";

import {
  admissionClockOffset,
  currentDaytimeHourSlot as householdCurrentDaytimeHourSlot,
  householdDateTime,
  householdLocalDate,
  nextDaytimeHourCheck,
  nextMailCheck,
  quietHoursEnd,
} from "~/lib/household-date";
import { quietHoursEndAt } from "~/server/machinery/provider-gate/policy";

import type {
  PassDurationSample,
  ScheduledPassEntry,
  ScheduledPassState,
} from "./rpc";
import type { activeRuns, scheduledPasses } from "./sql-schema";

export const HOT_FINISHED_RUN_LIMIT = 100;
export const PASS_HISTORY_LIMIT = 500;
export const DURATION_HISTORY_LIMIT = 12;
export const DIRTY_ROW_ID = 1;
export const SCHEDULE_STATE_ROW_ID = 1;
export const PASS_CLAIM_LEASE_MS = 180_000;
export const FAILED_EPHEMERAL_PRUNE_AGE_MS = 7 * 86_400_000;
export const DEFAULT_MAX_ATTEMPTS = 5;
export const PASS_TRANSIENT_FAILURES_PER_ATTEMPT = 5;
const BACKOFF_BASE_MS = 30_000;
export const BACKOFF_MAX_MS = 60 * 60_000;
export const STALE_RUN_GRACE_MS = 15 * 60_000;
export const RECOVERY_GRACE_MS = 60_000;
export const RECOVERY_MAX_BACKOFF_MS = 5 * 60_000;
export const CALENDAR_INVALIDATE_PASS = "calendar.invalidate";
export const DRAIN_PASS = "household.drain";
export const STATEMENT_HISTORY_PASS = "statement.classify-history";
export const IMAGE_METADATA_PASS = "image.metadata";
export const PROBE_RELEASE_PASS = "probe.release";
export const FUNDING_RESUME_PASS = "funding.resume";

export const PROBE_WAIT_CAUSES: readonly KernelWaitCause[] = [
  "configuration",
  "rendition",
  "sweep_turn",
];

export const STALLED_QUIET_HOURS_WAIT_CAUSES = new Set<KernelWaitCause>([
  "rate_limited",
  "rate_limit",
  "provider_capacity",
  "funding",
  "gate_contention",
  "coordinator_slots_full",
]);

const scheduledPassStateSchema = z.enum([
  "idle",
  "due",
  "running",
  "waiting",
  "failed",
]);

const durationSampleSchema = z.object({
  ms: z.number(),
  at: z.string(),
});

export const drainProgressSchema = z.object({
  id: z.string().min(1),
  phase: z.enum(["admitting", "draining", "idle", "failed"]),
  startedAt: z.string().min(1),
  processed: z.number().int().nonnegative(),
});

export const calendarInvalidateCursorSchema = z.object({
  origin: z.url(),
  reason: z.string(),
});

export interface HouseholdMachineryLoaders {
  loadCalendarClient: () => Promise<
    typeof import("~/server/domains/calendar/repo/client")
  >;
}

export interface HouseholdStoreDeps {
  readonly db: DrizzleSqliteDODatabase;
  readonly storage: DurableObjectState["storage"];
  readonly getEnv: () => Env;
  readonly loaders: HouseholdMachineryLoaders;
  readonly ensureInitialized: () => Promise<void>;
  readonly rearmAlarm: (
    now?: number,
    minDelayMs?: number,
    options?: { includeDaytimeSlot?: boolean },
  ) => Promise<boolean>;
  readonly publishChange: (shortcode: string | null) => Promise<void>;
}

export function backoffMs(attempts: number): number {
  return Math.min(
    BACKOFF_MAX_MS,
    BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1),
  );
}

export function minNonNull(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

export function nextDaytimeSlotMs(now: number): number {
  const offset = admissionClockOffset();
  return nextMailCheck(new Date(now + offset)).getTime() - offset;
}

export function nextDaytimeHourSlotMs(now: number): number {
  const offset = admissionClockOffset();
  return nextDaytimeHourCheck(new Date(now + offset)).getTime() - offset;
}

export function currentDaytimeHourSlot(
  now: number,
): { day: string; hour: number; slot: string } | null {
  const offset = admissionClockOffset();
  return householdCurrentDaytimeHourSlot(new Date(now + offset));
}

export function currentDaytimeSlot(
  now: number,
): { day: string; slot: string } | null {
  const offset = admissionClockOffset();
  const effective = new Date(now + offset);
  if (quietHoursEnd(effective) !== null) return null;
  const day = householdLocalDate(effective);
  const evening = householdDateTime(day, 19 * 60);
  const slot = effective >= evening ? `${day}/19` : `${day}/07`;
  return { day, slot };
}

export function parseWaitCause(value: string | null): KernelWaitCause | null {
  if (!value) return null;
  const parsed = kernelWaitCause.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function parsePassState(value: string): ScheduledPassState {
  const parsed = scheduledPassStateSchema.safeParse(value);
  return parsed.success ? parsed.data : "idle";
}

export function parseJson(raw: string | null): KernelJson | null {
  if (!raw) return null;
  try {
    const parsed = kernelJson.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function parseDurationHistory(raw: string | null): PassDurationSample[] {
  if (!raw) return [];
  try {
    const parsed = z.array(durationSampleSchema).safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

export function isJsonObject(
  value: KernelJson | null | undefined,
): value is Record<string, KernelJson> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function mergeResultCursorField(
  fresh: KernelJson | null,
  previous: KernelJson | null,
  field: string | null | undefined,
): KernelJson | null {
  if (!field || !isJsonObject(previous) || !(field in previous)) return fresh;
  const base: Record<string, KernelJson> = isJsonObject(fresh)
    ? { ...fresh }
    : {};
  base[field] = previous[field] ?? null;
  return base;
}

export function toIso(ms: number | null): string | null {
  return ms !== null ? new Date(ms).toISOString() : null;
}

export function computeQuietWait(
  dueAtMs: number | null,
  now: number,
  routine: boolean,
  admittedAtMs: number | null,
): KernelWaitCause | null {
  if (!routine || admittedAtMs !== null || dueAtMs === null) return null;
  const quietEnd = quietHoursEndAt(Math.max(dueAtMs, now));
  return quietEnd !== null && quietEnd > dueAtMs ? "quiet_hours" : null;
}

export function toActiveRunSummary(
  row: typeof activeRuns.$inferSelect,
): ActiveRunSummary {
  const parsedStatus = activeRunStatus.safeParse(row.status);
  return {
    runId: row.runId,
    shortcode: row.shortcode,
    purpose: row.purpose,
    status: parsedStatus.success ? parsedStatus.data : "running",
    waitingCause: parseWaitCause(row.waitingCause),
    waitingGateKey: row.waitingGateKey,
    waitingDetail: row.waitingDetail,
    retryAt: toIso(row.retryAtMs),
    yieldedToDaylight: row.yieldedToDaylight !== 0,
    updatedAt: new Date(row.updatedAtMs).toISOString(),
    finishedAt: toIso(row.finishedAtMs),
  };
}

export function toScheduledPassEntry(
  row: typeof scheduledPasses.$inferSelect,
): ScheduledPassEntry {
  return {
    name: row.name,
    key: row.key,
    state: parsePassState(row.state),
    routine: row.routine !== 0,
    priority: row.priority,
    admittedAt: toIso(row.admittedAtMs),
    nextDueAt: toIso(row.nextDueAtMs),
    waitCause: parseWaitCause(row.waitCause),
    yieldedToDaylight: row.yieldedToDaylight !== 0,
    claimToken: row.claimToken,
    claimDeadline: toIso(row.claimDeadlineMs),
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
    transientFailures: row.transientFailures,
    lastStartedAt: toIso(row.lastStartedAtMs),
    lastDoneAt: toIso(row.lastDoneAtMs),
    lastError: row.lastError,
    durationHistory: parseDurationHistory(row.durationHistoryJson),
    cursor: parseJson(row.cursorJson),
    restartPending: row.restartPending !== 0,
    restartCursor: parseJson(row.restartCursorJson),
    restartFloorMs: row.restartFloorMs,
    censusStartedAt: toIso(row.censusStartedAtMs),
    ephemeral: row.ephemeral !== 0,
    updatedAt: new Date(row.updatedAtMs).toISOString(),
  };
}
