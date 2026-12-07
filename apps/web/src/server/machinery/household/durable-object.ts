import type {
  ActiveRunSummary,
  MachineryDirtyStatus,
} from "@cubby/schemas/provider-gate";

import { SqlDurableObject } from "~/server/durable-sql-object";

import type {
  HouseholdMachineryDurableObjectImpl,
  HouseholdMachineryLoaders,
} from "./durable-object-impl";
import type {
  ArmWakeRecoveryInput,
  CheckpointPassInput,
  CoordinatorSlotResult,
  DrainProgressState,
  HouseholdMachineryRpc,
  MarkDirtyDrainedInput,
  NotifyDirtyInput,
  OfferKernelWakeInput,
  ParkedCauseKind,
  PassHistoryEntry,
  ScheduledPassEntry,
  SchedulePassInput,
  SchedulePassResult,
  ScheduleStateSnapshot,
  SettlePassInput,
  SettlePassResult,
  StartDrainResult,
  WakePassesResult,
  WakePassTarget,
  WakeWaitingByCauseInput,
  WakeWaitingByCauseResult,
  WatchdogTickResult,
} from "./rpc";

const HOUSEHOLD_LOADERS: HouseholdMachineryLoaders = {
  loadCalendarClient: () => import("~/server/domains/calendar/repo/client"),
};

/**
 * Thin Durable Object shell exported from `cf-server.ts`; loads the machinery
 * implementation on first invocation so cold Worker entries stay lean.
 */
export class HouseholdMachineryDurableObject
  extends SqlDurableObject
  implements HouseholdMachineryRpc
{
  private impl?: Promise<HouseholdMachineryDurableObjectImpl>;

  private getImpl(): Promise<HouseholdMachineryDurableObjectImpl> {
    this.impl ??= import("./durable-object-impl")
      .then(
        ({ HouseholdMachineryDurableObjectImpl }) =>
          new HouseholdMachineryDurableObjectImpl(
            this.ctx,
            () => this.env,
            HOUSEHOLD_LOADERS,
          ),
      )
      .catch((error) => {
        this.impl = undefined;
        throw error;
      });
    return this.impl;
  }

  protected override async onOperatorWrite(): Promise<void> {
    await (await this.getImpl()).onOperatorWrite();
  }

  async upsertRun(summary: ActiveRunSummary): Promise<void> {
    return (await this.getImpl()).upsertRun(summary);
  }

  async finishRun(summary: ActiveRunSummary): Promise<void> {
    return (await this.getImpl()).finishRun(summary);
  }

  async getRun(runIdOrShortcode: string): Promise<ActiveRunSummary | null> {
    return (await this.getImpl()).getRun(runIdOrShortcode);
  }

  async listRuns(options?: {
    includeFinished?: boolean;
    limit?: number;
  }): Promise<ActiveRunSummary[]> {
    return (await this.getImpl()).listRuns(options);
  }

  async acquireCoordinatorSlot(
    runId: string,
    options?: { maxSlots?: number; leaseMs?: number; now?: number },
  ): Promise<CoordinatorSlotResult> {
    return (await this.getImpl()).acquireCoordinatorSlot(runId, options);
  }

  async releaseCoordinatorSlot(runId: string): Promise<void> {
    return (await this.getImpl()).releaseCoordinatorSlot(runId);
  }

  async notifyDirty(
    input?: number | NotifyDirtyInput,
  ): Promise<MachineryDirtyStatus> {
    return (await this.getImpl()).notifyDirty(input);
  }

  async markDirtyDrained(
    input?: number | MarkDirtyDrainedInput,
  ): Promise<MachineryDirtyStatus> {
    return (await this.getImpl()).markDirtyDrained(input);
  }

  async dirtyStatus(): Promise<MachineryDirtyStatus> {
    return (await this.getImpl()).dirtyStatus();
  }

  async schedulePass(input: SchedulePassInput): Promise<SchedulePassResult> {
    return (await this.getImpl()).schedulePass(input);
  }

  async settlePass(input: SettlePassInput): Promise<SettlePassResult> {
    return (await this.getImpl()).settlePass(input);
  }

  async checkpointPass(input: CheckpointPassInput): Promise<{ ok: boolean }> {
    return (await this.getImpl()).checkpointPass(input);
  }

  async renewPassClaim(
    name: string,
    key: string,
    token: string,
    leaseMs?: number,
  ): Promise<{ ok: boolean; deadlineMs: number | null }> {
    return (await this.getImpl()).renewPassClaim(name, key, token, leaseMs);
  }

  async cancelPass(name: string, key: string): Promise<void> {
    return (await this.getImpl()).cancelPass(name, key);
  }

  async getScheduledPass(
    name: string,
    key?: string,
  ): Promise<ScheduledPassEntry | null> {
    return (await this.getImpl()).getScheduledPass(name, key);
  }

  async listScheduledPasses(): Promise<ScheduledPassEntry[]> {
    return (await this.getImpl()).listScheduledPasses();
  }

  async wakePasses(
    targets: readonly WakePassTarget[],
    options?: { member?: boolean; now?: number },
  ): Promise<WakePassesResult> {
    return (await this.getImpl()).wakePasses(targets, options);
  }

  async wakeWaitingByCause(
    input: WakeWaitingByCauseInput,
  ): Promise<WakeWaitingByCauseResult> {
    return (await this.getImpl()).wakeWaitingByCause(input);
  }

  async retryPass(
    name: string,
    key: string,
    now?: number,
  ): Promise<{ retried: boolean }> {
    return (await this.getImpl()).retryPass(name, key, now);
  }

  async promotePass(
    name: string,
    key: string,
    now?: number,
  ): Promise<{ promoted: boolean }> {
    return (await this.getImpl()).promotePass(name, key, now);
  }

  async drainProgress(): Promise<DrainProgressState | null> {
    return (await this.getImpl()).drainProgress();
  }

  async startDrain(now?: number): Promise<StartDrainResult> {
    return (await this.getImpl()).startDrain(now);
  }

  async scheduleState(): Promise<ScheduleStateSnapshot> {
    return (await this.getImpl()).scheduleState();
  }

  async noteParkedCause(kind: ParkedCauseKind, now?: number): Promise<void> {
    return (await this.getImpl()).noteParkedCause(kind, now);
  }

  async passHistory(sinceMs?: number): Promise<PassHistoryEntry[]> {
    return (await this.getImpl()).passHistory(sinceMs);
  }

  async armWakeRecovery(input: ArmWakeRecoveryInput): Promise<void> {
    return (await this.getImpl()).armWakeRecovery(input);
  }

  async offerKernelWake(input: OfferKernelWakeInput): Promise<string | null> {
    return (await this.getImpl()).offerKernelWake(input);
  }

  async clearKernelWake(delivered: readonly string[]): Promise<void> {
    return (await this.getImpl()).clearKernelWake(delivered);
  }

  async hasPendingWakeRecovery(token: string): Promise<boolean> {
    return (await this.getImpl()).hasPendingWakeRecovery(token);
  }

  async claimWakeRecoveryBatch(
    id: string,
    tokens: readonly string[],
  ): Promise<string[]> {
    return (await this.getImpl()).claimWakeRecoveryBatch(id, tokens);
  }

  async ackWakeRecovery(
    tokens: readonly string[],
    batchId?: string,
  ): Promise<void> {
    return (await this.getImpl()).ackWakeRecovery(tokens, batchId);
  }

  async watchdogTick(scheduledTimeMs?: number): Promise<WatchdogTickResult> {
    return (await this.getImpl()).watchdogTick(scheduledTimeMs);
  }

  async alarm(): Promise<void> {
    return (await this.getImpl()).alarm();
  }
}
