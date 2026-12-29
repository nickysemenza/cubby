import type { DurableObjectState } from "@cloudflare/workers-types";

import { SqlDurableObject } from "~/server/durable-sql-object";

import { CronGateDurableObjectImpl } from "./durable-object-impl";
import type {
  CronGateAdmission,
  CronGateJobKey,
  CronGateProviderKey,
  CronGateProviderOutcome,
  CronGateProviderState,
  CronGateRpc,
  CronGateSettingKey,
  CronGateSlotOptions,
  CronGateSlotResult,
  CronGateStatus,
  CronGateTickResult,
  SweepClaimInput,
  SweepClaimResult,
  SweepHold,
  SweepOutcome,
  SweepSettlement,
} from "./rpc";

/**
 * Thin Durable Object shell exported from `cf-server.ts` (ADR 0036).
 * Replaces HouseholdMachineryDO, RunDO, and ProviderGateDO with quiet-hours
 * gating, provider rate-limit backoffs, daytime job slots, and slot leases.
 */
export class CronGateDurableObject
  extends SqlDurableObject
  implements CronGateRpc
{
  private readonly impl: CronGateDurableObjectImpl;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.impl = new CronGateDurableObjectImpl(this.ctx.storage.sql);
  }

  async tick(scheduledTimeMs: number): Promise<CronGateTickResult> {
    return this.impl.tick(scheduledTimeMs);
  }

  async checkProviderGate(
    provider: CronGateProviderKey,
    options?: { respectQuietHours?: boolean; nowMs?: number },
  ): Promise<CronGateAdmission> {
    return this.impl.checkProviderGate(provider, options);
  }

  async recordProviderOutcome(
    provider: CronGateProviderKey,
    outcome: CronGateProviderOutcome,
    nowMs?: number,
  ): Promise<CronGateProviderState> {
    return this.impl.recordProviderOutcome(provider, outcome, nowMs);
  }

  async clearProviderGate(
    provider: CronGateProviderKey,
    nowMs?: number,
  ): Promise<CronGateProviderState> {
    return this.impl.clearProviderGate(provider, nowMs);
  }

  async acquireSlot(
    pool: string,
    holderId: string,
    leaseToken: string,
    options?: CronGateSlotOptions,
  ): Promise<CronGateSlotResult> {
    return this.impl.acquireSlot(pool, holderId, leaseToken, options);
  }

  async releaseSlot(
    pool: string,
    holderId: string,
    leaseToken: string,
  ): Promise<boolean> {
    return this.impl.releaseSlot(pool, holderId, leaseToken);
  }

  async activeSlotCount(pool: string, nowMs?: number): Promise<number> {
    return this.impl.activeSlotCount(pool, nowMs);
  }

  async claimSweep(
    pool: string,
    input: SweepClaimInput,
  ): Promise<SweepClaimResult> {
    return this.impl.claimSweep(pool, input);
  }

  async renewSweep(
    pool: string,
    token: string,
    leaseMs: number,
    nowMs?: number,
  ): Promise<SweepHold> {
    return this.impl.renewSweep(pool, token, leaseMs, nowMs);
  }

  async settleSweep(
    pool: string,
    token: string,
    outcome: SweepOutcome,
    nowMs?: number,
  ): Promise<SweepSettlement> {
    return this.impl.settleSweep(pool, token, outcome, nowMs);
  }

  async pauseSweep(
    pool: string,
    from: string,
    nowMs?: number,
  ): Promise<{ paused: boolean }> {
    return this.impl.pauseSweep(pool, from, nowMs);
  }

  async recordJobOutcome(
    jobKey: CronGateJobKey,
    outcome: {
      startedAtMs?: number | null;
      finishedAtMs?: number | null;
      status: "ok" | "error" | "running";
      error?: string | null;
    },
    nowMs?: number,
  ): Promise<void> {
    return this.impl.recordJobOutcome(jobKey, outcome, nowMs);
  }

  async status(nowMs?: number): Promise<CronGateStatus> {
    return this.impl.status(nowMs);
  }

  async getSetting(key: CronGateSettingKey): Promise<string | null> {
    return this.impl.getSetting(key);
  }

  async setSetting(
    key: CronGateSettingKey,
    value: string | null,
    options?: { ifCurrent?: string | null; nowMs?: number },
  ) {
    return this.impl.setSetting(key, value, options);
  }
}
