import type { DurableObjectState } from "@cloudflare/workers-types";
import type { ProviderGateState } from "@cubby/schemas/provider-gate";
import {
  BACKGROUND_TASK_MESSAGE_VERSION,
  type BackgroundTaskMessageInput,
} from "@cubby/schemas/queue-messages";
import { createLogger } from "@cubby/worker-tracing";

import { admissionClockOffset, quietHoursEnd } from "~/lib/household-date";
import { RUN_EXECUTE_PASS } from "~/server/domains/run/repo/run-execution";
import { SqlDurableObject } from "~/server/durable-sql-object";

import type {
  ShopOrderSearch,
  ShopPendingFetchHost,
  ShopPendingFetchInput,
  ShopRead,
} from "../policy/read";
import {
  PREFETCH_TTL_MS,
  PREFETCH_WAKE_RETRY_MS,
  ShopAccountStore,
  shopSearchCacheKey,
  type PendingShopFetch,
  type PrefetchedShopFetch,
} from "../repo/account-store";
import type { ShopMcpClient } from "../service/mcp-client";
import { ShopOAuthSession } from "../service/oauth";
import type { ShopAccountRpc } from "./rpc";

const log = createLogger("shop.do");
function quietHoursEndAt(ms: number): number | null {
  const offset = admissionClockOffset();
  const end = quietHoursEnd(new Date(ms + offset));
  return end ? end.getTime() - offset : null;
}

export class ShopAccountDurableObject
  extends SqlDurableObject
  implements ShopAccountRpc
{
  private readonly store: ShopAccountStore;
  private readonly oauth: ShopOAuthSession;
  private mcpModule?: Promise<typeof import("../service/mcp-client")>;
  private shopClient?: Promise<ShopMcpClient>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new ShopAccountStore(ctx.storage);
    this.oauth = new ShopOAuthSession(this.store, undefined, async (token) => {
      const { ShopMcpClient } = await this.loadMcp();
      const profile = await new ShopMcpClient({
        retryAfterMs: () => this.store.retryAfterMs(),
        limit: (ms, upstream) => this.store.limit(ms, upstream),
        recordSuccess: () => this.store.clearLimitStreak(),
        accessToken: async () => token,
      }).getAccount();
      return profile.buyer?.email ?? null;
    });
  }

  private loadMcp() {
    this.mcpModule ??= import("../service/mcp-client");
    return this.mcpModule;
  }

  private getShop() {
    this.shopClient ??= this.loadMcp().then(
      ({ ShopMcpClient }) =>
        new ShopMcpClient({
          retryAfterMs: () => this.store.retryAfterMs(),
          limit: (ms, upstream) => this.store.limit(ms, upstream),
          recordSuccess: () => this.store.clearLimitStreak(),
          accessToken: () => this.oauth.accessToken(),
        }),
    );
    return this.shopClient;
  }

  // workerd preserves standard Error messages but drops custom exception fields across RPC.
  private async shopRead<T>(
    operation: (shop: ShopMcpClient) => Promise<T>,
  ): Promise<ShopRead<T>> {
    const [{ ShopRateLimitedError, ShopUpstreamRejectedError }, shop] =
      await Promise.all([this.loadMcp(), this.getShop()]);
    try {
      return { ok: true as const, data: await operation(shop) };
    } catch (error) {
      if (error instanceof ShopRateLimitedError) {
        if (error.source === "local_gate") await this.store.recordDeferral();
        if (error.detail) await this.store.recordErrorDetail(error.detail);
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
    const [status, gate] = await Promise.all([
      this.oauth.status(),
      this.store.gate(),
    ]);
    return { connected: status.connected, ...gate };
  }
  async providerGateState(
    gateKey: string,
    label: string,
  ): Promise<ProviderGateState> {
    const now = Date.now();
    const [status, details] = await Promise.all([
      this.oauth.status(),
      this.store.gateDetails(),
    ]);
    const quietEnd = quietHoursEndAt(now);
    let gateStatus: ProviderGateState["status"];
    let blockedUntil: string | null = null;
    if (!status.connected) {
      gateStatus = "disconnected";
    } else if (details.retryAt) {
      gateStatus = "rate_limited";
      const retryMs = Date.parse(details.retryAt);
      blockedUntil = new Date(
        quietEnd !== null ? Math.max(retryMs, quietEnd) : retryMs,
      ).toISOString();
    } else if (quietEnd !== null && details.waitingRunCount > 0) {
      gateStatus = "quiet_hours";
      blockedUntil = new Date(quietEnd).toISOString();
    } else {
      gateStatus = "open";
    }
    return {
      gateKey,
      provider: "shop",
      label,
      connected: status.connected,
      status: gateStatus,
      blockedUntil,
      streak: details.streak,
      upstream429Count: details.upstream429Count,
      localDeferralCount: details.localDeferralCount,
      lastErrorDetail: details.lastErrorDetail,
      waitingRunCount: details.waitingRunCount,
      updatedAt: details.updatedAt,
    };
  }
  status() {
    return this.oauth.status();
  }
  startDevice() {
    return this.oauth.startDevice();
  }
  pollDevice() {
    return this.oauth.pollDevice();
  }
  async disconnect() {
    await this.store.clearAllFetches();
    await this.ctx.storage.deleteAlarm();
    return this.oauth.disconnect();
  }
  searchOrders(input: ShopOrderSearch) {
    return this.shopRead((shop) => shop.searchOrders(input));
  }
  async schedulePendingFetch(input: ShopPendingFetchInput) {
    const now = Date.now();
    const requested = Math.max(input.readyAt, now + 1_000);
    const morning = quietHoursEndAt(requested);
    const readyAt = morning ? Math.max(requested, morning) : requested;
    await this.store.schedulePendingFetch({ ...input, readyAt });
    await this.rearmAlarm(now);
  }
  async consumePrefetchedOrders(runId: string, request: ShopOrderSearch) {
    const result = await this.store.consumePrefetched(runId, request);
    await this.rearmAlarm();
    return result;
  }
  async cancelPendingFetch(runId: string) {
    await this.store.cancelFetch(runId);
    await this.rearmAlarm();
  }
  async alarm(): Promise<void> {
    const now = Date.now();
    await this.ctx.storage.deleteAlarm();
    if (quietHoursEndAt(now)) {
      await this.rearmAlarm(now);
      return;
    }
    await this.deliverStalePrefetched(now);
    const gateWait = await this.store.retryAfterMs();
    if (gateWait > 0) {
      await this.rearmAlarm(now);
      return;
    }
    const pending = await this.store.listPendingFetches();
    const due = this.pickNextDueFetch(pending, now);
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
        await this.store.schedulePendingFetch({
          ...due,
          readyAt: nextMorning ? Math.max(nextReady, nextMorning) : nextReady,
        });
        await this.rearmAlarm(afterNow);
        return;
      }
      const fetchedAt = Date.now();
      const cached: PrefetchedShopFetch = {
        runId: due.runId,
        generation: due.generation,
        requestKey: shopSearchCacheKey(due.request),
        fetchedAt,
        lastWakeAt: fetchedAt,
        response,
        ...(due.host ? { host: due.host } : {}),
      };
      await this.store.savePrefetched(cached);
      const woke = await this.enqueueRunWake(due.runId, due.host);
      if (!woke)
        await this.store.updatePrefetched({ ...cached, lastWakeAt: 0 });
    } catch (error) {
      log.warn("shop_pending_fetch_failed", {
        runId: due.runId,
        error: error instanceof Error ? error.message : String(error),
      });
      await this.store.deletePendingFetch(due.runId);
      await this.enqueueRunWake(due.runId, due.host);
    }
    await this.rearmAlarm();
  }
  private pickNextDueFetch(
    entries: readonly PendingShopFetch[],
    now: number,
  ): PendingShopFetch | null {
    const due = entries.filter((entry) => entry.readyAt <= now);
    if (!due.length) return null;
    due.sort((a, b) => {
      if (a.mode !== b.mode) return a.mode === "incremental" ? -1 : 1;
      return a.readyAt - b.readyAt;
    });
    return due[0] ?? null;
  }
  private async deliverStalePrefetched(now: number) {
    const prefetched = await this.store.listPrefetched();
    for (const entry of prefetched) {
      if (now - entry.fetchedAt > PREFETCH_TTL_MS) {
        await this.store.deletePrefetched(entry.runId);
        continue;
      }
      if (now - entry.lastWakeAt >= PREFETCH_WAKE_RETRY_MS) {
        const woke = await this.enqueueRunWake(entry.runId, entry.host);
        if (woke)
          await this.store.updatePrefetched({ ...entry, lastWakeAt: now });
      }
    }
  }
  private async enqueueRunWake(
    runId: string,
    host?: ShopPendingFetchHost,
  ): Promise<boolean> {
    if (host === "run") {
      const runNamespace = this.env.RUN;
      if (!runNamespace) return false;
      try {
        const stub = runNamespace.get(runNamespace.idFromName(runId), {
          locationHint: "wnam",
        });
        await stub.wake("shop_prefetch");
        return true;
      } catch (error) {
        log.error("shop_run_wake_failed", {
          runId,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    }
    const queue = this.env.BACKGROUND_QUEUE;
    if (!queue) return false;
    try {
      await queue.sendBatch([
        {
          body: {
            version: BACKGROUND_TASK_MESSAGE_VERSION,
            queueType: "background",
            admitted: true,
            wakePasses: [{ name: RUN_EXECUTE_PASS, key: runId }],
          } satisfies BackgroundTaskMessageInput,
        },
      ]);
      return true;
    } catch (error) {
      log.error("shop_wake_enqueue_failed", {
        runId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }
  private async rearmAlarm(now = Date.now()) {
    const [pending, prefetched, gateWait] = await Promise.all([
      this.store.listPendingFetches(),
      this.store.listPrefetched(),
      this.store.retryAfterMs(),
    ]);
    const candidates: number[] = [];
    const gateUntil = gateWait > 0 ? now + gateWait : 0;
    for (const entry of pending) {
      candidates.push(Math.max(entry.readyAt, gateUntil));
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
  getAccount() {
    return this.shopRead((shop) => shop.getAccount());
  }
  lookupCatalog(ids: string[]) {
    return this.shopRead((shop) => shop.lookupCatalog(ids));
  }
  getProduct(id: string) {
    return this.shopRead((shop) => shop.getProduct(id));
  }
}
