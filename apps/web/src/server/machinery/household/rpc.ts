import type { KernelWaitCause } from "@cubby/schemas/kernel/machinery";
import type {
  ActiveRunSummary,
  MachineryDirtyStatus,
} from "@cubby/schemas/provider-gate";

export interface ScheduledPassEntry {
  name: string;
  key: string;
  nextDueAt: string | null;
  waitCause: KernelWaitCause | null;
  yieldedToDaylight: boolean;
  cursor: unknown;
  updatedAt: string;
}

export type CoordinatorSlotResult =
  | { ok: true; expiresAtMs: number }
  | { ok: false; retryAtMs: number; activeCount: number };

export interface HouseholdMachineryRpc {
  upsertRun(summary: ActiveRunSummary): Promise<void>;
  finishRun(summary: ActiveRunSummary): Promise<void>;
  getRun(runIdOrShortcode: string): Promise<ActiveRunSummary | null>;
  listRuns(options?: {
    includeFinished?: boolean;
    limit?: number;
  }): Promise<ActiveRunSummary[]>;
  notifyDirty(now?: number): Promise<MachineryDirtyStatus>;
  markDirtyDrained(now?: number): Promise<MachineryDirtyStatus>;
  dirtyStatus(): Promise<MachineryDirtyStatus>;
  upsertScheduledPass(entry: {
    name: string;
    key: string;
    nextDueAtMs: number | null;
    waitCause?: KernelWaitCause | null;
    yieldedToDaylight?: boolean;
    cursor?: unknown;
  }): Promise<void>;
  listScheduledPasses(): Promise<ScheduledPassEntry[]>;
  acquireCoordinatorSlot(
    runId: string,
    options?: { maxSlots?: number; leaseMs?: number; now?: number },
  ): Promise<CoordinatorSlotResult>;
  releaseCoordinatorSlot(runId: string): Promise<void>;
}
