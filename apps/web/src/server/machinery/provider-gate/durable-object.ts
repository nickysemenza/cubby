import type { DurableObjectState } from "@cloudflare/workers-types";
import {
  providerGateProvider,
  providerGateStatus,
  type ProviderGateProvider,
  type ProviderGateState,
  type ProviderGateStatus,
} from "@cubby/schemas/provider-gate";
import {
  BACKGROUND_TASK_MESSAGE_VERSION,
  type BackgroundTaskMessageInput,
} from "@cubby/schemas/queue-messages";
import { createLogger } from "@cubby/worker-tracing";
import { and, asc, desc, eq, lte, min } from "drizzle-orm";
import {
  drizzle,
  type DrizzleSqliteDODatabase,
} from "drizzle-orm/durable-sqlite";

import { admissionClockOffset, quietHoursEnd } from "~/lib/household-date";
import { RUN_EXECUTE_PASS } from "~/server/domains/run/repo/run-execution";
import { SqlDurableObject } from "~/server/durable-sql-object";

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
const DEFAULT_BASE_BACKOFF_MS = 60_000;
const MAX_BACKOFF_MS = 4 * 60 * 60_000;
const SINGLETON_ROW_ID = 1;

function quietHoursEndAt(ms: number): number | null {
  const offset = admissionClockOffset();
  const end = quietHoursEnd(new Date(ms + offset));
  return end ? end.getTime() - offset : null;
}

function parseProviderFromKey(key: string): ProviderGateProvider {
  const prefix = key.split(":")[0];
  const parsed = providerGateProvider.safeParse(prefix);
  return parsed.success ? parsed.data : "gmail";
}

function parseStatus(value: string): ProviderGateStatus {
  const parsed = providerGateStatus.safeParse(value);
  return parsed.success ? parsed.data : "open";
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
    const quietEnd = quietHoursEndAt(now);
    const activeBlock =
      row.blockedUntilMs !== null && row.blockedUntilMs > now
        ? row.blockedUntilMs
        : null;

    let status: ProviderGateStatus;
    let blockedUntil: string | null = null;
    if (!connected) {
      status = "disconnected";
    } else if (activeBlock !== null) {
      const stored = parseStatus(row.status);
      status =
        stored === "funding" || stored === "rate_limited"
          ? stored
          : "rate_limited";
      blockedUntil = new Date(
        quietEnd !== null ? Math.max(activeBlock, quietEnd) : activeBlock,
      ).toISOString();
    } else if (quietEnd !== null && waiters.length > 0) {
      status = "quiet_hours";
      blockedUntil = new Date(quietEnd).toISOString();
    } else {
      status = "open";
    }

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

    const activeBlock =
      row?.blockedUntilMs !== null &&
      row?.blockedUntilMs !== undefined &&
      row.blockedUntilMs > now
        ? row.blockedUntilMs
        : null;

    const candidates: number[] = [];
    if (earliestImmediateWaiter?.earliest != null) {
      const ready = earliestImmediateWaiter.earliest;
      candidates.push(
        activeBlock !== null ? Math.max(ready, activeBlock) : ready,
      );
    }
    if (earliestQuietWaiter?.earliest != null) {
      const ready = earliestQuietWaiter.earliest;
      const base = activeBlock !== null ? Math.max(ready, activeBlock) : ready;
      const quietEnd = quietHoursEndAt(Math.max(base, now));
      candidates.push(quietEnd !== null ? Math.max(base, quietEnd) : base);
    }
    if (candidates.length === 0 && activeBlock !== null) {
      const quietEnd = quietHoursEndAt(Math.max(activeBlock, now));
      candidates.push(
        quietEnd !== null ? Math.max(activeBlock, quietEnd) : activeBlock,
      );
    }

    if (candidates.length === 0) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const nextAt = Math.min(...candidates);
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
    return row.blockedUntilMs !== null && row.blockedUntilMs > now
      ? new Date(row.blockedUntilMs).toISOString()
      : null;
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

    const quietEnd =
      input.respectQuietHours !== false ? quietHoursEndAt(now) : null;
    const activeBlock =
      row.blockedUntilMs !== null && row.blockedUntilMs > now
        ? row.blockedUntilMs
        : null;
    const requestedReady = input.readyAtMs ?? now;

    if (activeBlock !== null || quietEnd !== null || requestedReady > now) {
      const targetMs = Math.max(
        requestedReady,
        activeBlock ?? 0,
        quietEnd ?? 0,
      );
      const respectQuiet = input.respectQuietHours !== false ? 1 : 0;
      const host = input.host ?? "pass";
      await this.db
        .insert(gateWaiters)
        .values({
          runId: input.runId,
          priority: input.priority,
          readyAtMs: targetMs,
          respectQuietHours: respectQuiet,
          host,
          registeredAtMs: now,
        })
        .onConflictDoUpdate({
          target: gateWaiters.runId,
          set: {
            priority: input.priority,
            readyAtMs: targetMs,
            respectQuietHours: respectQuiet,
            host,
          },
        });
      if (activeBlock !== null) {
        await this.db
          .update(gateState)
          .set({
            localDeferralCount: row.localDeferralCount + 1,
            updatedAtMs: now,
          })
          .where(eq(gateState.id, SINGLETON_ROW_ID));
      }
      await this.rearmAlarm(now);
      const cause =
        activeBlock !== null
          ? row.status === "funding"
            ? "funding"
            : "rate_limited"
          : quietEnd !== null
            ? "quiet_hours"
            : "rate_limited";
      return {
        ok: false,
        cause,
        retryAt: new Date(targetMs).toISOString(),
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

    const nextStreak = row.streak + 1;
    const computedMs = Math.min(
      MAX_BACKOFF_MS,
      DEFAULT_BASE_BACKOFF_MS * 2 ** (nextStreak - 1),
    );
    const delayMs = Math.max(computedMs, input.retryAfterMs ?? 0);
    const blockedUntilMs = now + delayMs;
    const nextStatus: ProviderGateStatus =
      input.outcome === "funding" ? "funding" : "rate_limited";

    await this.db
      .update(gateState)
      .set({
        status: nextStatus,
        blockedUntilMs,
        streak: nextStreak,
        upstream429Count:
          row.upstream429Count + (input.outcome === "rate_limited" ? 1 : 0),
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
    await this.rearmAlarm(now);
    await this.publishGateChange();
    return this.toPublicState(now);
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    await this.ctx.storage.deleteAlarm();
    const row = await this.ensureRow(now);
    const isQuiet = quietHoursEndAt(now) !== null;
    if (row.blockedUntilMs !== null && row.blockedUntilMs > now) {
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
      const sent = await this.enqueueRunWake(
        due.runId,
        due.host === "run" ? "run" : "pass",
      );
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

  private async enqueueRunWake(
    runId: string,
    host: "pass" | "run",
  ): Promise<boolean> {
    if (host === "run") {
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
    if (!this.env.BACKGROUND_QUEUE) return false;
    const message: BackgroundTaskMessageInput = {
      version: BACKGROUND_TASK_MESSAGE_VERSION,
      queueType: "background",
      wakePasses: [{ name: RUN_EXECUTE_PASS, key: runId }],
    };
    try {
      await this.env.BACKGROUND_QUEUE.sendBatch([{ body: message }]);
      return true;
    } catch (error) {
      log.warn("provider_gate_wake_enqueue_failed", {
        runId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }
}
