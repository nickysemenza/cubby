import type { ProviderGateState } from "@cubby/schemas/provider-gate";
import { createLogger } from "@cubby/worker-tracing";

import { SqlDurableObject } from "~/server/durable-sql-object";
import {
  gateStatus,
  quietHoursEndAt,
} from "~/server/machinery/cron-gate/policy";
import { BACKGROUND_JOB_MESSAGE_VERSION } from "~/server/worker/background-jobs";

import {
  SHOP_PACING_DETAIL,
  type ShopOrders,
  type ShopOrderSearch,
  type ShopPendingFetchInput,
  type ShopPrefetchState,
  type ShopRead,
} from "../policy/read";
import type {
  PendingShopFetch,
  PrefetchedShopFetch,
  ShopAccountStore,
} from "../repo/account-store";
import type { ShopMcpClient } from "../service/mcp-client";
import type { ShopOAuthSession } from "../service/oauth";
import type { ShopAccountRpc } from "./rpc";

const log = createLogger("shop.do");

function formatRetryDuration(ms: number): string {
  const totalSeconds = Math.max(1, Math.ceil(ms / 1_000));
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  if (minutes > 0)
    return minutes < 10 && seconds > 0
      ? `${minutes}m ${seconds}s`
      : `${minutes}m`;
  return `${seconds}s`;
}

function formatShopRateLimitIssue(
  retryAfterMs: number,
  details: { streak: number; lastErrorDetail: string | null },
): string {
  const wait = formatRetryDuration(retryAfterMs);
  const streak = details.streak > 1 ? `; streak ${details.streak}` : "";
  const detail = details.lastErrorDetail ? `: ${details.lastErrorDetail}` : ".";
  return `Shop rate-limited (retry in ${wait}${streak})${detail}`;
}

type ShopRuntime = {
  store: ShopAccountStore;
  oauth: ShopOAuthSession;
  accountStore: typeof import("../repo/account-store");
};

export class ShopAccountDurableObject
  extends SqlDurableObject
  implements ShopAccountRpc
{
  private runtime?: Promise<ShopRuntime>;
  private mcpModule?: Promise<typeof import("../service/mcp-client")>;
  private shopClient?: Promise<ShopMcpClient>;

  private getRuntime(): Promise<ShopRuntime> {
    this.runtime ??= Promise.all([
      import("../repo/account-store"),
      import("../service/oauth"),
    ])
      .then(([accountStore, { ShopOAuthSession }]) => {
        const store = new accountStore.ShopAccountStore(this.ctx.storage);
        const oauth = new ShopOAuthSession(store, undefined, async (token) => {
          const { ShopMcpClient } = await this.loadMcp();
          const profile = await new ShopMcpClient({
            retryAfterMs: () => store.retryAfterMs(),
            limit: (ms, upstream) => store.limit(ms, upstream),
            recordSuccess: () => store.clearLimitStreak(),
            accessToken: async () => token,
          }).getAccount();
          return profile.buyer?.email ?? null;
        });
        return { store, oauth, accountStore };
      })
      .catch((error) => {
        this.runtime = undefined;
        throw error;
      });
    return this.runtime;
  }

  private loadMcp() {
    this.mcpModule ??= import("../service/mcp-client");
    return this.mcpModule;
  }

  private getShop() {
    this.shopClient ??= Promise.all([this.loadMcp(), this.getRuntime()]).then(
      ([{ ShopMcpClient }, { store, oauth }]) =>
        new ShopMcpClient({
          retryAfterMs: () => store.retryAfterMs(),
          limit: (ms, upstream) => store.limit(ms, upstream),
          recordSuccess: () => store.clearLimitStreak(),
          accessToken: () => oauth.accessToken(),
        }),
    );
    return this.shopClient;
  }

  // workerd preserves standard Error messages but drops custom exception fields across RPC.
  private async shopRead<T>(
    operation: (shop: ShopMcpClient) => Promise<T>,
  ): Promise<ShopRead<T>> {
    const [
      { ShopRateLimitedError, ShopUpstreamRejectedError },
      shop,
      { store },
    ] = await Promise.all([this.loadMcp(), this.getShop(), this.getRuntime()]);
    try {
      return { ok: true as const, data: await operation(shop) };
    } catch (error) {
      if (error instanceof ShopRateLimitedError) {
        if (error.source === "local_gate") await store.recordDeferral();
        if (error.detail) await store.recordErrorDetail(error.detail);
        await this.publishGateChange();
        return {
          ok: false as const,
          code: error.code,
          source: error.source,
          retryAfterMs: error.retryAfterMs,
          ...(error.detail && { detail: error.detail }),
        };
      }
      if (error instanceof ShopUpstreamRejectedError) {
        return {
          ok: false as const,
          code: error.code,
          ...(error.detail && { detail: error.detail }),
        };
      }
      throw error;
    }
  }
  private async publishGateChange() {
    try {
      await this.env.DB_FRESHNESS?.getByName("household").publishChanges({
        providerGate: null,
        machinery: null,
      });
    } catch {
      // SILENT: Best-effort UI refresh doorbell; clients resync on reconnect or next read.
    }
  }
  protected override onOperatorWrite() {
    return this.rearmAlarm();
  }
  async gateState() {
    const { store, oauth } = await this.getRuntime();
    const [status, gate] = await Promise.all([oauth.status(), store.gate()]);
    return { connected: status.connected, ...gate };
  }
  async providerGateState(
    gateKey: string,
    label: string,
  ): Promise<ProviderGateState> {
    const now = Date.now();
    const { store, oauth } = await this.getRuntime();
    const [status, details] = await Promise.all([
      oauth.status(),
      store.gateDetails(),
    ]);
    const { status: gateStatusValue, blockedUntil } = gateStatus({
      now,
      connected: status.connected,
      blockedUntilMs: details.retryAt ? Date.parse(details.retryAt) : null,
      blockedStatus: "rate_limited",
      waitingRunCount: details.waitingRunCount,
    });
    return {
      gateKey,
      provider: "shop",
      label,
      connected: status.connected,
      status: gateStatusValue,
      blockedUntil,
      streak: details.streak,
      upstream429Count: details.upstream429Count,
      localDeferralCount: details.localDeferralCount,
      lastErrorDetail: details.lastErrorDetail,
      waitingRunCount: details.waitingRunCount,
      updatedAt: details.updatedAt,
    };
  }
  async status() {
    const { store, oauth } = await this.getRuntime();
    const status = await oauth.status();
    if (!status.issue && status.connected && status.retryAfterMs > 0) {
      const details = await store.gateDetails();
      return {
        ...status,
        issue: formatShopRateLimitIssue(status.retryAfterMs, details),
      };
    }
    return status;
  }
  async clearRateLimit() {
    const now = Date.now();
    const { store, oauth } = await this.getRuntime();
    await store.clearRateLimit(now);
    await this.rearmAlarm(now);
    await this.publishGateChange();
    return oauth.status();
  }
  async startDevice() {
    const { oauth } = await this.getRuntime();
    return oauth.startDevice();
  }
  async pollDevice() {
    const { oauth } = await this.getRuntime();
    return oauth.pollDevice();
  }
  async disconnect() {
    const { store, oauth } = await this.getRuntime();
    await store.clearAllFetches();
    await this.ctx.storage.deleteAlarm();
    return oauth.disconnect();
  }
  async searchOrders(
    input: ShopOrderSearch,
    options?: { paced?: boolean },
  ): Promise<ShopRead<ShopOrders>> {
    if (options?.paced) {
      const { store } = await this.getRuntime();
      const now = Date.now();
      const paceWait = await store.paceDelayMs(now);
      // Pacing is a short scheduled interval, not a rate limit: it never counts
      // as a deferral or blocks the gate.
      if (paceWait > 0)
        return {
          ok: false as const,
          code: "shop_rate_limited",
          source: "local_gate",
          retryAfterMs: paceWait,
          detail: SHOP_PACING_DETAIL,
        };
      const result = await this.shopRead((shop) => shop.searchOrders(input));
      if (result.ok) {
        await store.recordPacedFetch(Date.now());
      }
      return result;
    }
    return this.shopRead((shop) => shop.searchOrders(input));
  }
  async schedulePendingFetch(input: ShopPendingFetchInput) {
    const { store } = await this.getRuntime();
    const now = Date.now();
    const requested = Math.max(input.readyAt, now + 1_000);
    const morning = quietHoursEndAt(requested);
    const readyAt = morning ? Math.max(requested, morning) : requested;
    await store.schedulePendingFetch({ ...input, readyAt });
    await this.rearmAlarm(now);
  }
  async consumePrefetchedOrders(
    runId: string,
    request: ShopOrderSearch,
    generation?: number,
  ): Promise<ShopPrefetchState> {
    const { store } = await this.getRuntime();
    const result = await store.consumePrefetched(runId, request, generation);
    const pending =
      result || generation === undefined
        ? null
        : await store.pendingFetch(runId, generation, request);
    await this.rearmAlarm();
    if (result) return { state: "ready", response: result };
    return pending
      ? { state: "pending", readyAt: pending.readyAt }
      : { state: "none" };
  }
  async cancelPendingFetch(runId: string, generation?: number) {
    const { store } = await this.getRuntime();
    await store.cancelFetch(runId, generation);
    await this.rearmAlarm();
  }
  async alarm(): Promise<void> {
    const {
      store,
      accountStore: {
        ALARM_FETCH_PACE_MS,
        comparePendingFetches,
        shopSearchCacheKey,
      },
    } = await this.getRuntime();
    const now = Date.now();
    await this.ctx.storage.deleteAlarm();
    if (quietHoursEndAt(now)) {
      await this.rearmAlarm(now);
      return;
    }
    await this.deliverStalePrefetched(now);
    const gateWait = await store.retryAfterMs();
    if (gateWait > 0) {
      await this.rearmAlarm(now);
      return;
    }
    const paceWait = await store.paceDelayMs(now);
    if (paceWait > 0) {
      await this.rearmAlarm(now);
      return;
    }
    const pending = await store.listPendingFetches();
    const due = this.pickNextDueFetch(pending, now, comparePendingFetches);
    if (!due) {
      await this.rearmAlarm(now);
      return;
    }
    try {
      const response = await this.searchOrders(due.request);
      if (!response.ok && response.code === "shop_rate_limited") {
        const afterNow = Date.now();
        const nextReady = afterNow + response.retryAfterMs;
        const nextMorning = quietHoursEndAt(nextReady);
        await store.schedulePendingFetch({
          ...due,
          readyAt: nextMorning ? Math.max(nextReady, nextMorning) : nextReady,
        });
        await this.rearmAlarm(afterNow);
        return;
      }
      const fetchedAt = Date.now();
      await store.recordPacedFetch(fetchedAt, ALARM_FETCH_PACE_MS);
      const cached: PrefetchedShopFetch = {
        runId: due.runId,
        generation: due.generation,
        requestKey: shopSearchCacheKey(due.request),
        fetchedAt,
        lastWakeAt: fetchedAt,
        response,
      };
      const saved = await store.savePrefetched(cached);
      if (saved) {
        const woke = await this.enqueueRunWake(due.runId, due.generation);
        if (!woke) await store.updatePrefetched({ ...cached, lastWakeAt: 0 });
      }
    } catch (error) {
      log.warn("shop_pending_fetch_failed", {
        runId: due.runId,
        generation: due.generation,
        error: error instanceof Error ? error.message : String(error),
      });
      await store.deletePendingFetch(due.runId, due.generation);
      await this.enqueueRunWake(due.runId, due.generation);
    }
    await this.rearmAlarm();
  }
  private pickNextDueFetch(
    entries: readonly PendingShopFetch[],
    now: number,
    compare: (a: PendingShopFetch, b: PendingShopFetch) => number,
  ): PendingShopFetch | null {
    const due = entries.filter((entry) => entry.readyAt <= now);
    if (!due.length) return null;
    due.sort(compare);
    return due[0] ?? null;
  }
  private async deliverStalePrefetched(now: number) {
    const {
      store,
      accountStore: { PREFETCH_TTL_MS, PREFETCH_WAKE_RETRY_MS },
    } = await this.getRuntime();
    const prefetched = await store.listPrefetched();
    for (const entry of prefetched) {
      if (now - entry.fetchedAt > PREFETCH_TTL_MS) {
        await store.deletePrefetched(entry.runId, entry.generation);
        continue;
      }
      if (now - entry.lastWakeAt >= PREFETCH_WAKE_RETRY_MS) {
        const woke = await this.enqueueRunWake(entry.runId, entry.generation);
        if (woke) await store.updatePrefetched({ ...entry, lastWakeAt: now });
      }
    }
  }
  private async enqueueRunWake(
    runId: string,
    generation: number,
  ): Promise<boolean> {
    const queue = this.env.BACKGROUND_QUEUE;
    if (!queue) return false;
    try {
      await queue.send({
        version: BACKGROUND_JOB_MESSAGE_VERSION,
        kind: "run_step",
        runId,
        purpose: "shop_sync",
        reason: "shop_prefetch",
      });
      return true;
    } catch (error) {
      log.error("shop_run_wake_failed", {
        runId,
        generation,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }
  private async rearmAlarm(now = Date.now()) {
    const {
      store,
      accountStore: { PREFETCH_TTL_MS, PREFETCH_WAKE_RETRY_MS },
    } = await this.getRuntime();
    const [pending, prefetched, gateWait, nextAllowedAt] = await Promise.all([
      store.listPendingFetches(),
      store.listPrefetched(),
      store.retryAfterMs(),
      store.nextAllowedAtMs(),
    ]);
    const candidates: number[] = [];
    const gateUntil = gateWait > 0 ? now + gateWait : 0;
    const minFetchAt = Math.max(gateUntil, nextAllowedAt);
    for (const entry of pending) {
      candidates.push(Math.max(entry.readyAt, minFetchAt));
    }
    for (const entry of prefetched) {
      if (now - entry.fetchedAt > PREFETCH_TTL_MS) continue;
      candidates.push(
        entry.lastWakeAt > 0
          ? entry.lastWakeAt + PREFETCH_WAKE_RETRY_MS
          : now + PREFETCH_WAKE_RETRY_MS,
      );
    }
    if (!candidates.length) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    let nextAt = Math.max(now + 1_000, Math.min(...candidates));
    const morning = quietHoursEndAt(nextAt);
    if (morning) nextAt = Math.max(nextAt, morning);
    await this.ctx.storage.setAlarm(nextAt);
  }
  getOrder(id: string) {
    return this.shopRead((shop) => shop.getOrder(id));
  }
}
