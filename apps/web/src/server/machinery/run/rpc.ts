import type { KernelWaitCause } from "@cubby/schemas/kernel/machinery";

export type HostedRunPurpose =
  | "shop_sync"
  | "mail_discovery"
  | "mail_import"
  | "photo_inventory"
  | "sweep"
  | "maintenance"
  | "mail_reclassify";

export type RunActorStatus =
  | "starting"
  | "confirmed"
  | "running"
  | "parked"
  | "flushing"
  | "finishing"
  | "completed"
  | "failed"
  | "cancelled";

export interface RunStartInput {
  runId: string;
  purpose: HostedRunPurpose;
  generation: number;
  trigger: "manual" | "scheduled" | "event" | "backfill";
  memberRequested: boolean;
  /** Purpose-specific immutable start input (JSON-serializable). */
  input: Record<string, unknown>;
  /** Optional initial cursor payload written alongside run_meta. */
  initialCursor?: Record<string, unknown>;
  /** Optional initial delay before first alarm turn. */
  runAfterMs?: number;
  /** Initial Neon commitSeq already landed on this Run (used on retry after teardown). */
  commitSeqBase?: number;
  /** True when the Neon Run row already exists with commitSeq = 0. */
  neonRowConfirmed?: boolean;
  /** Optional 2-phase confirm deadline for member starts before Neon commit. */
  confirmDeadlineMs?: number;
}

export interface RunResumeInput {
  generation: number;
  memberRequested: boolean;
  /** Current Neon Run.commitSeq so resumed actors never replay stale sequence numbers. */
  commitSeqBase?: number;
  runAfterMs?: number;
  reason?: string;
}

export interface RunCancelInput {
  generation?: number;
  reason?: string;
}

export interface RunActorState {
  runId: string;
  purpose: HostedRunPurpose | null;
  generation: number;
  trigger: string | null;
  memberRequested: boolean;
  status: RunActorStatus | "empty";
  waitCause: KernelWaitCause | null;
  gateKey: string | null;
  retryAt: string | null;
  attempts: number;
  lastError: string | null;
  commitSeqLanded: number;
  commitSeqNext: number;
  cancelRequestedAt: string | null;
  updatedAt: string | null;
}

export interface RunEnqueueEventOptions {
  generation?: number;
  memberRequested?: boolean;
  drainAdmitted?: boolean;
  runAfterMs?: number;
}

export interface RunWakeOptions {
  generation?: number;
}

export interface RunActorRpc {
  start(input: RunStartInput): Promise<RunActorState>;
  confirm(generation?: number): Promise<RunActorState>;
  wake(
    reason?: string,
    runAfterMs?: number,
    options?: RunWakeOptions,
  ): Promise<RunActorState>;
  pause(reason?: string): Promise<RunActorState>;
  resume(input: RunResumeInput): Promise<RunActorState>;
  cancel(input?: RunCancelInput): Promise<RunActorState>;
  promote(generation?: number): Promise<RunActorState>;
  retrySlice(generation?: number): Promise<RunActorState>;
  enqueueEvent(
    event: Record<string, unknown>,
    options?: RunEnqueueEventOptions,
  ): Promise<RunActorState>;
  state(): Promise<RunActorState>;
}
