import type { DurableObjectState } from "@cloudflare/workers-types";
import {
  providerGateProvider,
  providerGateStatus,
  type ProviderGateProvider,
  type ProviderGateState,
} from "@cubby/schemas/provider-gate";
import { createLogger } from "@cubby/worker-tracing";
import { and, asc, desc, eq, lte, min } from "drizzle-orm";
import {
  drizzle,
  type DrizzleSqliteDODatabase,
} from "drizzle-orm/durable-sqlite";

import { SqlDurableObject } from "~/server/durable-sql-object";
import {
  activeBlock,
  admission,
  GATE_BASE_BACKOFF_MS,
  gateStatus,
  nextWakeAt,
  quietHoursEndAt,
  settleOutcome,
} from "~/server/machinery/provider-gate/policy";

import { initializeProviderGate } from "./initialization";
import type {
  ProviderGateAcquireInput,
  ProviderGateAcquireResult,
  ProviderGateConfigureInput,
  ProviderGateOutcomeInput,
  ProviderGateRpc,
} from "./rpc";
import { gateState, gateWaiters } from "./sql-schema";

const log = createLogger("provider-gate.do");
const SINGLETON_ROW_ID = 1;

function parseProviderFromKey(key: string): ProviderGateProvider {
  const prefix = key.split(":")[0];
  const parsed = providerGateProvider.safeParse(prefix);
  return parsed.success ? parsed.data : "gmail";
}

/** The blocked status a stored row reports while its block is in force. */
function blockedStatus(value: string): "funding" | "rate_limited" {
  const parsed = providerGateStatus.safeParse(value);
  return parsed.success && parsed.data === "funding"
    ? "funding"
    : "rate_limited";
}

export class ProviderGateDurableObject
  extends SqlDurableObject
  implements ProviderGateRpc
{
  private readonly db: DrizzleSqliteDODatabase;
  private initialized?: Promise<void>;
  private enqueueFailures = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage, { paramsInErrors: true });
  }

  private ensureInitialized() {
    this.initialized ??= this.ctx.blockConcurrencyWhile(() =>
      initializeProviderGate(this.ctx.storage),
    );
    return this.initialized;
  }

  private defaultGateKey() {
    return this.ctx.id.name ?? `gmail:${this.ctx.id.toString().slice(0, 8)}`;
  }

  private async ensureRow(now: number) {
    await this.ensureInitialized();
    const existing = await this.db
      .select()
      .from(gateState)
      .where(eq(gateState.id, SINGLETON_ROW_ID))
      .limit(1);
    if (existing[0]) return existing[0];
    const gateKey = this.defaultGateKey();
    const provider = parseProviderFromKey(gateKey);
    const inserted: typeof gateState.$inferSelect = {
      id: SINGLETON_ROW_ID,
      gateKey,
      provider,
      label: gateKey,
      connected: 1,
      status: "open",
      blockedUntilMs: null,
      streak: 0,
      upstream429Count: 0,
      localDeferralCount: 0,
      lastErrorDetail: null,
      updatedAtMs: now,
    };
    await this.db
      .insert(gateState)
      .values(inserted)
      .onConflictDoNothing({ target: gateState.id });
    return (
      (
        await this.db
          .select()
          .from(gateState)
          .where(eq(gateState.id, SINGLETON_ROW_ID))
          .limit(1)
      )[0] ?? inserted
    );
  }

  private async toPublicState(now: number): Promise<ProviderGateState> {
    const row = await this.ensureRow(now);
    const waiters = await this.db
      .select({ runId: gateWaiters.runId })
      .from(gateWaiters);
    const connected = row.connected !== 0;
    const { status, blockedUntil } = gateStatus({
      now,
      connected,
      blockedUntilMs: row.blockedUntilMs,
      blockedStatus: blockedStatus(row.status),
      waitingRunCount: waiters.length,
    });

    return {
      gateKey: row.gateKey,
      provider: parseProviderFromKey(row.provider),
      label: row.label,
      connected,
      status,
      blockedUntil,
      streak: row.streak,
      upstream429Count: row.upstream429Count,
      localDeferralCount: row.localDeferralCount,
      lastErrorDetail: row.lastErrorDetail,
      waitingRunCount: waiters.length,
      updatedAt: new Date(row.updatedAtMs).toISOString(),
    };
  }

  private async publishGateChange() {
    try {
      await this.env.DB_FRESHNESS?.getByName("household").publishChanges({
        providerGate: null,
        machinery: null,
      });
    } catch (error) {
      log.warn("provider_gate_doorbell_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async rearmAlarm(now = Date.now(), minDelayMs = 1_000) {
    await this.ensureInitialized();
    const row = (
      await this.db
        .select()
        .from(gateState)
        .where(eq(gateState.id, SINGLETON_ROW_ID))
        .limit(1)
    )[0];
    const [earliestQuietWaiter] = await this.db
      .select({ earliest: min(gateWaiters.readyAtMs) })
      .from(gateWaiters)
      .where(eq(gateWaiters.respectQuietHours, 1));
    const [earliestImmediateWaiter] = await this.db
      .select({ earliest: min(gateWaiters.readyAtMs) })
      .from(gateWaiters)
      .where(eq(gateWaiters.respectQuietHours, 0));

    const nextAt = nextWakeAt({
      now,
      blockedUntilMs: row?.blockedUntilMs ?? null,
      earliestImmediateMs: earliestImmediateWaiter?.earliest ?? null,
      earliestQuietMs: earliestQuietWaiter?.earliest ?? null,
    });
    if (nextAt === null) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    await this.ctx.storage.setAlarm(Math.max(nextAt, now + minDelayMs));
  }

  protected override onOperatorWrite() {
    return this.rearmAlarm();
  }

  async gateState(now = Date.now()): Promise<ProviderGateState> {
    return this.toPublicState(now);
  }

  async enforcedRetryAt(now = Date.now()): Promise<string | null> {
    const row = await this.ensureRow(now);
    const block = activeBlock(row.blockedUntilMs, now);
    return block === null ? null : new Date(block).toISOString();
  }

  async configure(
    input: ProviderGateConfigureInput,
  ): Promise<ProviderGateState> {
    const now = Date.now();
    await this.ensureRow(now);
    await this.db
      .update(gateState)
      .set({
        gateKey: input.gateKey,
        provider: input.provider,
        label: input.label,
        connected: input.connected ? 1 : 0,
        status: input.connected ? "open" : "disconnected",
        updatedAtMs: now,
      })
      .where(eq(gateState.id, SINGLETON_ROW_ID));
    return this.toPublicState(now);
  }

  async acquireOrPark(
    input: ProviderGateAcquireInput,
  ): Promise<ProviderGateAcquireResult> {
    const now = input.now ?? Date.now();
    const row = await this.ensureRow(now);
    if (row.connected === 0) {
      return {
        ok: false,
        cause: "configuration",
        retryAt: null,
        detail: `${row.label} is disconnected`,
      };
    }

    const admitted = admission({
      now,
      blockedUntilMs: row.blockedUntilMs,
      blockedStatus: blockedStatus(row.status),
      readyAtMs: input.readyAtMs,
      respectQuietHours: input.respectQuietHours !== false,
    });
    if (!admitted.admitted) {
      const respectQuiet = input.respectQuietHours !== false ? 1 : 0;
      await this.db
        .insert(gateWaiters)
        .values({
          runId: input.runId,
          priority: input.priority,
          readyAtMs: admitted.retryAtMs,
          respectQuietHours: respectQuiet,
          registeredAtMs: now,
        })
        .onConflictDoUpdate({
          target: gateWaiters.runId,
          set: {
            priority: input.priority,
            readyAtMs: admitted.retryAtMs,
            respectQuietHours: respectQuiet,
          },
        });
      if (admitted.deferredByBlock) {
        await this.db
          .update(gateState)
          .set({
            localDeferralCount: row.localDeferralCount + 1,
            updatedAtMs: now,
          })
          .where(eq(gateState.id, SINGLETON_ROW_ID));
      }
      await this.rearmAlarm(now);
      return {
        ok: false,
        cause: admitted.cause,
        retryAt: new Date(admitted.retryAtMs).toISOString(),
        detail: row.lastErrorDetail,
      };
    }

    await this.db.delete(gateWaiters).where(eq(gateWaiters.runId, input.runId));
    return { ok: true, leaseId: crypto.randomUUID() };
  }

  async reportOutcome(
    input: ProviderGateOutcomeInput,
  ): Promise<{ blockedUntil: string | null; state: ProviderGateState }> {
    const now = input.now ?? Date.now();
    const row = await this.ensureRow(now);
    if (input.outcome === "ok") {
      const changed =
        row.status !== "open" ||
        row.blockedUntilMs !== null ||
        row.streak !== 0 ||
        row.lastErrorDetail !== null;
      await this.db
        .update(gateState)
        .set({
          status: "open",
          blockedUntilMs: null,
          streak: 0,
          lastErrorDetail: null,
          updatedAtMs: now,
        })
        .where(eq(gateState.id, SINGLETON_ROW_ID));
      await this.rearmAlarm(now);
      if (changed) await this.publishGateChange();
      return { blockedUntil: null, state: await this.toPublicState(now) };
    }

    const settled = settleOutcome(
      row,
      {
        kind: input.outcome === "funding" ? "funding" : "rate_limited",
        baseMs: GATE_BASE_BACKOFF_MS,
        retryAfterMs: input.retryAfterMs,
        upstream: input.outcome === "rate_limited",
      },
      now,
    );
    const blockedUntilMs = settled.blockedUntilMs ?? now;

    await this.db
      .update(gateState)
      .set({
        status: settled.status,
        blockedUntilMs,
        streak: settled.streak,
        upstream429Count: settled.upstream429Count,
        lastErrorDetail: input.detail ?? row.lastErrorDetail,
        updatedAtMs: now,
      })
      .where(eq(gateState.id, SINGLETON_ROW_ID));

    await this.rearmAlarm(now);
    await this.publishGateChange();
    return {
      blockedUntil: new Date(blockedUntilMs).toISOString(),
      state: await this.toPublicState(now),
    };
  }

  async cancelWaiter(runId: string): Promise<void> {
    await this.ensureInitialized();
    await this.db.delete(gateWaiters).where(eq(gateWaiters.runId, runId));
    await this.rearmAlarm();
  }

  async clearGate(now = Date.now()): Promise<ProviderGateState> {
    const row = await this.ensureRow(now);
    await this.db
      .update(gateState)
      .set({
        status: row.connected ? "open" : "disconnected",
        blockedUntilMs: null,
        streak: 0,
        lastErrorDetail: null,
        updatedAtMs: now,
      })
      .where(eq(gateState.id, SINGLETON_ROW_ID));
    // Release waiters whose readyAtMs absorbed the cleared block.
    await this.db
      .update(gateWaiters)
      .set({ readyAtMs: now })
      .where(lte(gateWaiters.registeredAtMs, now));
    await this.rearmAlarm(now);
    await this.publishGateChange();
    return this.toPublicState(now);
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    await this.ctx.storage.deleteAlarm();
    const row = await this.ensureRow(now);
    const isQuiet = quietHoursEndAt(now) !== null;
    if (activeBlock(row.blockedUntilMs, now) !== null) {
      await this.rearmAlarm(now);
      return;
    }

    if (!isQuiet && (row.blockedUntilMs !== null || row.status !== "open")) {
      await this.db
        .update(gateState)
        .set({
          status: row.connected ? "open" : "disconnected",
          blockedUntilMs: null,
          updatedAtMs: now,
        })
        .where(eq(gateState.id, SINGLETON_ROW_ID));
      await this.publishGateChange();
    }

    const dueFilter = isQuiet
      ? and(
          lte(gateWaiters.readyAtMs, now),
          eq(gateWaiters.respectQuietHours, 0),
        )
      : lte(gateWaiters.readyAtMs, now);
    const [due] = await this.db
      .select()
      .from(gateWaiters)
      .where(dueFilter)
      .orderBy(desc(gateWaiters.priority), asc(gateWaiters.readyAtMs))
      .limit(1);

    let minDelayMs = 1_000;
    if (due) {
      const sent = await this.enqueueRunWake(due.runId);
      if (sent) {
        this.enqueueFailures = 0;
        await this.db
          .delete(gateWaiters)
          .where(eq(gateWaiters.runId, due.runId));
      } else {
        this.enqueueFailures++;
        minDelayMs = Math.min(
          300_000,
          5_000 * 2 ** Math.min(this.enqueueFailures - 1, 6),
        );
      }
    }
    await this.rearmAlarm(Date.now(), minDelayMs);
  }

  private async enqueueRunWake(runId: string): Promise<boolean> {
    if (!this.env.RUN) return false;
    try {
      const stub = this.env.RUN.get(this.env.RUN.idFromName(runId), {
        locationHint: "wnam",
      });
      await stub.wake("provider_gate");
      return true;
    } catch (error) {
      log.warn("provider_gate_run_wake_failed", {
        runId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }
}
