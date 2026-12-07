import type {
  KernelJson,
  KernelWaitCause,
} from "@cubby/schemas/kernel/machinery";
import type {
  ActiveRunSummary,
  MachineryDirtyStatus,
} from "@cubby/schemas/provider-gate";

export type ScheduledPassState =
  | "idle"
  | "due"
  | "running"
  | "waiting"
  | "failed";

export interface PassDurationSample {
  ms: number;
  at: string;
}

export interface ScheduledPassEntry {
  name: string;
  key: string;
  state: ScheduledPassState;
  routine: boolean;
  priority: number;
  admittedAt: string | null;
  nextDueAt: string | null;
  waitCause: KernelWaitCause | null;
  yieldedToDaylight: boolean;
  claimToken: string | null;
  claimDeadline: string | null;
  attempts: number;
  maxAttempts: number;
  transientFailures: number;
  lastStartedAt: string | null;
  lastDoneAt: string | null;
  lastError: string | null;
  durationHistory: PassDurationSample[];
  cursor: KernelJson | null;
  restartPending: boolean;
  restartCursor: KernelJson | null;
  restartFloorMs: number | null;
  censusStartedAt: string | null;
  ephemeral: boolean;
  updatedAt: string;
}

type PassActiveStartMode = "restart" | "restart-now" | "restart-on-member";

export interface SchedulePassInput {
  name: string;
  key?: string;
  cursor?: KernelJson | null;
  /** Earliest due timestamp (ms); defaults to now. */
  availableAtMs?: number;
  /** True for background/automatic starts (quiet-hours gated). False for member/continuation starts. */
  routine?: boolean;
  /** True for member-initiated promotion (clears quiet-hours hold, sets admittedAt). */
  memberRequested?: boolean;
  /** Scheduled revival: resets attempts/transientFailures if exhausted, keeps cursor/lastError. */
  revive?: boolean;
  /** Matches Pass.activeStart semantics for coalescing an already-live pass. */
  activeStart?: PassActiveStartMode;
  restartFloorMs?: number | null;
  /** Preserves cursor[resultCursorField] across cycle restarts (e.g. "waitingFor"). */
  resultCursorField?: string | null;
  /** Higher priority dispatches first during routine slices (e.g. 10 for routinePriority, 0 default). */
  priority?: number;
  maxAttempts?: number;
  /** Auto-delete row from scheduled_passes on done (keyed one-shots: calendar.invalidate, mail.admission-release, location.inventory, image.metadata). */
  ephemeral?: boolean;
  /** When true, no-op if already queued/running with restartPending (used by requestSnapshotForWrite). */
  coalesce?: boolean;
  now?: number;
}

export interface SchedulePassResult {
  scheduled: boolean;
  live: boolean;
  state: ScheduledPassState;
  nextDueAt: string | null;
}

export interface SettlePassInput {
  name: string;
  key: string;
  token: string;
  outcome: "ok" | "error";
  done: boolean;
  cursor: KernelJson | null;
  /** Omit to continue now; null to park waiting on external wake; epoch ms for timed retry/wait. */
  nextDueAtMs?: number | null;
  waitCause?: KernelWaitCause | null;
  waitForDaylight?: boolean;
  /** Non-fatal itemError or fatal error string. */
  error?: string | null;
  /** Failure classification for outcome === "error". */
  failureKind?:
    | "transient"
    | "permanent"
    | "deferred"
    | "paused"
    | "interrupted";
  /** True when Pass.retryExhausted is set (schedules automatic attempt_limit_retrying). */
  retryExhausted?: boolean;
  resultCursorField?: string | null;
  durationSample?: PassDurationSample;
  /** For derived.snapshot: preserve history/durationsMs/cleanAt/failures into pending restart cursor. */
  restartCursorOverride?: KernelJson | null;
  now?: number;
}

export interface SettlePassResult {
  accepted: boolean;
  state: ScheduledPassState | "deleted";
  nextDueAt: string | null;
}

export interface CheckpointPassInput {
  name: string;
  key: string;
  token: string;
  cursor: KernelJson | null;
  /** Optional update to restart_cursor_json when carrying cycle history into a pending restart. */
  restartCursorOverride?: KernelJson | null;
  now?: number;
}

export interface WakePassTarget {
  name: string;
  key: string;
}

export interface WakePassesResult {
  woken: number;
}

export interface WakeWaitingByCauseInput {
  causes: readonly KernelWaitCause[];
  /** Optional substring/hash filter against waiting_detail (e.g. rendition sourceHash). */
  evidence?: string;
  now?: number;
}

export interface WakeWaitingByCauseResult {
  runsWoken: number;
  passesWoken: number;
}

export interface NotifyDirtyInput {
  routine?: boolean;
  now?: number;
}

export interface MarkDirtyDrainedInput {
  now?: number;
  /** Monotonic DO-local dirty_seq observed when this drain was dispatched; preferred over drainStartedAtMs. */
  dirtySeq?: number;
  /** Fallback timestamp (ms) when the consumer began draining Neon; preserves newer notifyDirty arrivals. */
  drainStartedAtMs?: number;
  /** Next due immediate ScopeDirty/Ask/Drift deadline in Neon (ms), or null if none. */
  nextImmediateAtMs?: number | null;
  /** Next due routine ScopeDirty/Ask/Drift deadline in Neon (ms), or null if none. */
  nextRoutineAtMs?: number | null;
  /** True if the consumer hit its budget with immediate work still due. */
  exhausted?: boolean;
  /** Whether routine work was eligible during this drain (defaults to outside quiet hours at start and finish). */
  routineDrained?: boolean;
}

export interface WatchdogTickResult {
  alarmArmed: boolean;
  slotAdmitted: string | null;
  upkeepAdmittedDay: string | null;
  staleRunsWoken: number;
  dispatched: boolean;
}

export interface DrainProgressState {
  id: string;
  phase: "admitting" | "draining" | "idle" | "failed";
  startedAt: string;
  processed: number;
}

export interface StartDrainResult {
  id: string;
  existing: boolean;
}

export type ParkedCauseKind = "probe" | "funding";

export interface ScheduleStateSnapshot {
  lastMailCheckSlot: string | null;
  lastGmailHourSlot: string | null;
  lastUpkeepDay: string | null;
  lastOauthPruneSlot: string | null;
  lastStaleRunCheckAt: string | null;
  lastPassFinishedAt: string | null;
  neonParkedProbes: boolean;
  neonFundingWaits: boolean;
}

export interface PassHistoryEntry {
  id: number;
  name: string;
  startedAt: string;
  doneAt: string;
}

export interface ArmWakeRecoveryInput {
  token: string;
  admitted?: true;
  at: string | null;
  ring?: true;
}

export interface OfferKernelWakeInput {
  at: string;
  arm?: { token: string; admitted?: true };
}

export type CoordinatorSlotResult =
  | { ok: true; expiresAtMs: number }
  | { ok: false; retryAtMs: number; activeCount: number };

export interface HouseholdMachineryRpc {
  // --- Active Runs (existing) ---
  upsertRun(summary: ActiveRunSummary): Promise<void>;
  finishRun(summary: ActiveRunSummary): Promise<void>;
  getRun(runIdOrShortcode: string): Promise<ActiveRunSummary | null>;
  listRuns(options?: {
    includeFinished?: boolean;
    limit?: number;
  }): Promise<ActiveRunSummary[]>;

  // --- Coordinator Slots (existing) ---
  acquireCoordinatorSlot(
    runId: string,
    options?: { maxSlots?: number; leaseMs?: number; now?: number },
  ): Promise<CoordinatorSlotResult>;
  releaseCoordinatorSlot(runId: string): Promise<void>;

  // --- Dirty Signal (evolved; backwards-compatible with bare number or input obj) ---
  notifyDirty(input?: number | NotifyDirtyInput): Promise<MachineryDirtyStatus>;
  markDirtyDrained(
    input?: number | MarkDirtyDrainedInput,
  ): Promise<MachineryDirtyStatus>;
  dirtyStatus(): Promise<MachineryDirtyStatus>;

  // --- Scheduled Passes (Ship 4) ---
  schedulePass(input: SchedulePassInput): Promise<SchedulePassResult>;
  settlePass(input: SettlePassInput): Promise<SettlePassResult>;
  checkpointPass(input: CheckpointPassInput): Promise<{ ok: boolean }>;
  renewPassClaim(
    name: string,
    key: string,
    token: string,
    leaseMs?: number,
  ): Promise<{ ok: boolean; deadlineMs: number | null }>;
  cancelPass(name: string, key: string): Promise<void>;
  getScheduledPass(
    name: string,
    key?: string,
  ): Promise<ScheduledPassEntry | null>;
  listScheduledPasses(): Promise<ScheduledPassEntry[]>;
  wakePasses(
    targets: readonly WakePassTarget[],
    options?: { member?: boolean; now?: number },
  ): Promise<WakePassesResult>;
  wakeWaitingByCause(
    input: WakeWaitingByCauseInput,
  ): Promise<WakeWaitingByCauseResult>;
  retryPass(
    name: string,
    key: string,
    now?: number,
  ): Promise<{ retried: boolean }>;
  promotePass(
    name: string,
    key: string,
    now?: number,
  ): Promise<{ promoted: boolean }>;

  // --- Drain, Schedule State, Watchdog, History ---
  watchdogTick(scheduledTimeMs?: number): Promise<WatchdogTickResult>;
  startDrain(now?: number): Promise<StartDrainResult>;
  drainProgress(): Promise<DrainProgressState | null>;
  scheduleState(): Promise<ScheduleStateSnapshot>;
  noteParkedCause(kind: ParkedCauseKind, now?: number): Promise<void>;
  passHistory(sinceMs?: number): Promise<PassHistoryEntry[]>;

  // --- Wake Recovery & Pending Kernel Wake (moved from DB_FRESHNESS) ---
  armWakeRecovery(input: ArmWakeRecoveryInput): Promise<void>;
  offerKernelWake(input: OfferKernelWakeInput): Promise<string | null>;
  clearKernelWake(delivered: readonly string[]): Promise<void>;
  hasPendingWakeRecovery(token: string): Promise<boolean>;
  claimWakeRecoveryBatch(
    id: string,
    tokens: readonly string[],
  ): Promise<string[]>;
  ackWakeRecovery(tokens: readonly string[], batchId?: string): Promise<void>;
}
