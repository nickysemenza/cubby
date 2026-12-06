import { z } from "zod";

import { drainProgress } from "./background-work";

const isoInstant = z.iso.datetime();

const schedulerGateLane = z.enum(["money", "catalog", "mail", "media"]);
export type SchedulerGateLane = z.infer<typeof schedulerGateLane>;

const schedulerLaneSummary = z.object({
  lane: schedulerGateLane,
  scopesReadyImmediate: z.number().int().nonnegative(),
  scopesReadyRoutine: z.number().int().nonnegative(),
  scopesClaimed: z.number().int().nonnegative(),
  scopesWaiting: z.number().int().nonnegative(),
  asksReadyImmediate: z.number().int().nonnegative(),
  asksReadyRoutine: z.number().int().nonnegative(),
  asksClaimed: z.number().int().nonnegative(),
  passesRunning: z.number().int().nonnegative(),
  passesDue: z.number().int().nonnegative(),
  passesWaiting: z.number().int().nonnegative(),
  passesFailed: z.number().int().nonnegative(),
  driftsPending: z.number().int().nonnegative(),
});
export type SchedulerLaneSummary = z.infer<typeof schedulerLaneSummary>;

const schedulerScopeQueue = z.object({
  kind: z.string().min(1),
  lane: schedulerGateLane,
  rank: z.number().int().nonnegative(),
  immediateReady: z.number().int().nonnegative(),
  routineReady: z.number().int().nonnegative(),
  claimed: z.number().int().nonnegative(),
  waiting: z.number().int().nonnegative(),
  stuck: z.number().int().nonnegative(),
  oldestReadyAt: isoInstant.nullable(),
});
export type SchedulerScopeQueue = z.infer<typeof schedulerScopeQueue>;

const schedulerAskQueue = z.object({
  feature: z.string().min(1),
  label: z.string().min(1),
  lane: schedulerGateLane,
  partition: z.string().nullable(),
  partitionSlots: z.number().int().positive().nullable(),
  partitionInFlight: z.number().int().nonnegative(),
  weight: z.number().int().positive(),
  immediateQueued: z.number().int().nonnegative(),
  routineQueued: z.number().int().nonnegative(),
  claimed: z.number().int().nonnegative(),
  external: z.number().int().nonnegative(),
  nextBatchSlots: z.number().int().nonnegative(),
  oldestQueuedAt: isoInstant.nullable(),
});
export type SchedulerAskQueue = z.infer<typeof schedulerAskQueue>;

const schedulerPassActionTarget = z.object({
  name: z.string().min(1),
  key: z.string().min(1),
  state: z.enum(["idle", "due", "running", "waiting", "failed"]),
  routine: z.boolean(),
  canPromote: z.boolean(),
  canRetry: z.boolean(),
  lastError: z.string().nullable(),
});
export type SchedulerPassActionTarget = z.infer<
  typeof schedulerPassActionTarget
>;

const schedulerPassQueue = z.object({
  name: z.string().min(1),
  lane: schedulerGateLane,
  weight: z.number().int().positive(),
  running: z.number().int().nonnegative(),
  dueImmediate: z.number().int().nonnegative(),
  dueRoutine: z.number().int().nonnegative(),
  waiting: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  nextTickSlots: z.number().int().nonnegative(),
  lastDurationMs: z.number().nonnegative().nullable(),
  lastDoneAt: isoInstant.nullable(),
  detail: z.string().nullable().optional(),
  actionTarget: schedulerPassActionTarget.nullable(),
});
export type SchedulerPassQueue = z.infer<typeof schedulerPassQueue>;

const schedulerPassHistoryItem = z.object({
  id: z.number().int(),
  name: z.string().min(1),
  lane: schedulerGateLane,
  startedAt: isoInstant,
  doneAt: isoInstant,
  durationMs: z.number().nonnegative(),
});
export type SchedulerPassHistoryItem = z.infer<typeof schedulerPassHistoryItem>;

export const schedulerStatus = z.object({
  observedAt: isoInstant,
  machineryAvailable: z.boolean(),
  quietHoursActive: z.boolean(),
  quietHoursEndsAt: isoInstant.nullable(),
  drain: drainProgress.nullable(),
  dirty: z.object({
    neonHasDirty: z.boolean(),
    lastNotifiedAt: isoInstant.nullable(),
    lastDrainedAt: isoInstant.nullable(),
  }),
  slots: z.object({
    passesRunning: z.number().int().nonnegative(),
    passesCapacity: z.number().int().positive(),
    askBatchSize: z.number().int().positive(),
    scopeBatchSize: z.number().int().positive(),
    immediateToRoutineRatio: z.string(),
    activeRuns: z.number().int().nonnegative(),
    coordinatorCapacity: z.number().int().positive(),
  }),
  lanes: z.array(schedulerLaneSummary),
  scopes: z.array(schedulerScopeQueue),
  asks: z.array(schedulerAskQueue),
  passes: z.array(schedulerPassQueue),
  recentPasses: z.array(schedulerPassHistoryItem),
});
export type SchedulerStatus = z.infer<typeof schedulerStatus>;
