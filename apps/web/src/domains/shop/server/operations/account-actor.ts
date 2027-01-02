import type { WebFetchAttemptInput } from "@cubby/schemas/web-fetch";

import type { ExternalAccountStore } from "~/server/generic/external-account/repo/store";
import type { ShopAccountRpc } from "~/server/generic/external-account/rpc";
import { quietHoursEndAt } from "~/server/machinery/cron-gate/policy";
import { createLogger } from "~/server/observability/log";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  type BackgroundJobMessage,
} from "~/server/worker/background-jobs";

import {
  SHOP_PACING_DETAIL,
  type ShopOrders,
  type ShopOrderSearch,
  type ShopPendingFetchInput,
  type ShopPrefetchState,
  type ShopRead,
} from "../policy/read";
import {
  ALARM_FETCH_PACE_MS,
  comparePendingFetches,
  PREFETCH_TTL_MS,
  PREFETCH_WAKE_RETRY_MS,
  type PrefetchedShopFetch,
  ShopAccountStore,
  shopSearchCacheKey,
} from "../repo/account-store";
import type { ShopMcpClient } from "../service/mcp-client";
import type { ShopOAuthSession } from "../service/oauth";

const log = createLogger("shop.account");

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

/** What the account object lends Shop: its storage, alarm, queue and telemetry. */
export type ShopAccountHost = {
  store: ExternalAccountStore;
  rearmAlarm(now?: number): Promise<void>;
  publishGateChange(): Promise<void>;
  enqueue(message: BackgroundJobMessage): Promise<boolean>;
  recordFetch(attempt: WebFetchAttemptInput): Promise<unknown>;
};

type McpModule = typeof import("../service/mcp-client");

/**
 * Shop inside its `ExternalAccountDurableObject`: OAuth device login and
 * refresh, gated MCP reads, and the alarm that fetches paced pages before
 * waking the Postgres Run. Heavy SDK modules load on first use.
 */
export class ShopAccountActor implements ShopAccountRpc {
  readonly shop: ShopAccountStore;
  private oauthSession?: Promise<ShopOAuthSession>;
  private mcpModule?: Promise<McpModule>;
  private client?: Promise<ShopMcpClient>;

  constructor(private readonly host: ShopAccountHost) {
    this.shop = new ShopAccountStore(host.store);
  }

  private access(accessToken: () => Promise<string>) {
    return {
      retryAfterMs: () => this.shop.retryAfterMs(),
      limit: (ms: number, upstream?: boolean) => this.shop.limit(ms, upstream),
      recordSuccess: () => this.shop.clearLimitStreak(),
      accessToken,
    };
  }

  private loadMcp() {
    this.mcpModule ??= import("../service/mcp-client");
    return this.mcpModule;
  }

  private getOAuth(): Promise<ShopOAuthSession> {
    this.oauthSession ??= import("../service/oauth")
      .then(
        ({ ShopOAuthSession }) =>
          new ShopOAuthSession(this.shop, undefined, async (token) => {
            const { ShopMcpClient } = await this.loadMcp();
            const profile = await new ShopMcpClient(
              this.access(async () => token),
              undefined,
              this.host.recordFetch,
            ).getAccount();
            return profile.buyer?.email ?? null;
          }),
      )
      .catch((error) => {
        this.oauthSession = undefined;
        throw error;
      });
    return this.oauthSession;
  }

  private getClient() {
    this.client ??= Promise.all([this.loadMcp(), this.getOAuth()]).then(
      ([{ ShopMcpClient }, oauth]) =>
        new ShopMcpClient(
          this.access(() => oauth.accessToken()),
          undefined,
          this.host.recordFetch,
        ),
    );
    return this.client;
  }

  // workerd preserves standard Error messages but drops custom exception fields across RPC.
  private async shopRead<T>(
    operation: (shop: ShopMcpClient) => Promise<T>,
  ): Promise<ShopRead<T>> {
    const [{ ShopRateLimitedError, ShopUpstreamRejectedError }, client] =
      await Promise.all([this.loadMcp(), this.getClient()]);
    try {
      return { ok: true as const, data: await operation(client) };
    } catch (error) {
      if (error instanceof ShopRateLimitedError) {
        if (error.source === "local_gate") this.shop.recordDeferral();
        this.shop.recordErrorDetail(error.detail);
        await this.host.publishGateChange();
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

  async status() {
    const status = await (await this.getOAuth()).status();
    if (!status.issue && status.connected && status.retryAfterMs > 0)
      return {
        ...status,
        issue: formatShopRateLimitIssue(
          status.retryAfterMs,
          this.host.store.gate(),
        ),
      };
    return status;
  }
  async startDevice() {
    return (await this.getOAuth()).startDevice();
  }
  async pollDevice() {
    return (await this.getOAuth()).pollDevice();
  }
  /** Revokes the grant; the account object then clears its buffers and alarm. */
  async disconnect() {
    await (await this.getOAuth()).disconnect();
  }
  async searchOrders(
    input: ShopOrderSearch,
    options?: { paced?: boolean },
  ): Promise<ShopRead<ShopOrders>> {
    if (!options?.paced)
      return this.shopRead((shop) => shop.searchOrders(input));
    const paceWait = this.shop.paceDelayMs(Date.now());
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
    if (result.ok) this.shop.recordPacedFetch(Date.now());
    return result;
  }
  getOrder(id: string) {
    return this.shopRead((shop) => shop.getOrder(id));
  }
  async schedulePendingFetch(input: ShopPendingFetchInput) {
    const now = Date.now();
    const requested = Math.max(input.readyAt, now + 1_000);
    const morning = quietHoursEndAt(requested);
    const readyAt = morning ? Math.max(requested, morning) : requested;
    this.shop.schedulePendingFetch({ ...input, readyAt });
    await this.host.rearmAlarm(now);
  }
  async consumePrefetchedOrders(
    runId: string,
    request: ShopOrderSearch,
    generation?: number,
  ): Promise<ShopPrefetchState> {
    const result = this.shop.consumePrefetched(runId, request, generation);
    const pending =
      result || generation === undefined
        ? null
        : this.shop.pendingFetch(runId, generation, request);
    await this.host.rearmAlarm();
    if (result)
      return {
        state: "ready",
        response: result.response,
        fetchedAt: result.fetchedAt,
      };
    return pending
      ? { state: "pending", readyAt: pending.readyAt }
      : { state: "none" };
  }
  async cancelPendingFetch(runId: string, generation?: number) {
    this.shop.cancelFetch(runId, generation);
    await this.host.rearmAlarm();
  }

  /** The daytime alarm: wake Runs for cached pages, then fetch one due page. */
  async onAlarm(now: number) {
    await this.deliverStalePrefetched(now);
    if ((await this.shop.retryAfterMs()) > 0) return;
    if (this.shop.paceDelayMs(now) > 0) return;
    const due = this.shop
      .listPendingFetches()
      .filter((entry) => entry.readyAt <= now)
      .sort(comparePendingFetches)[0];
    if (!due) return;
    // Legacy backfill alarms (undated `status: "all"` or dated history windows)
    // must route back through the step executor so the daily Shop history
    // allowance and household refusal cutoff gate every older-page fetch.
    const isBackfillPrefetch =
      due.mode === "backfill" ||
      due.request.filters?.status === "all" ||
      due.request.filters?.date?.to !== undefined;
    if (isBackfillPrefetch) {
      if (await this.enqueueRunWake(due.runId)) {
        this.shop.deletePendingFetch(due.runId, due.generation);
      } else {
        this.shop.schedulePendingFetch({
          ...due,
          readyAt: Math.max(due.readyAt, Date.now() + ALARM_FETCH_PACE_MS),
        });
      }
      return;
    }
    const isCurrent = () =>
      this.shop.pendingFetch(due.runId, due.generation, due.request);
    const fetchedAt = Date.now();
    let response: ShopRead<ShopOrders>;
    try {
      response = await this.searchOrders(due.request);
    } catch (error) {
      const current = isCurrent();
      if (!current) return;
      log.warn("shop_pending_fetch_failed", {
        runId: due.runId,
        generation: due.generation,
        error: error instanceof Error ? error.message : String(error),
      });
      // Keep a fallback alarm when the queue cannot wake the Run.
      this.shop.schedulePendingFetch({
        ...current,
        readyAt: Math.max(current.readyAt, Date.now() + ALARM_FETCH_PACE_MS),
      });
      if ((await this.enqueueRunWake(due.runId)) && isCurrent())
        this.shop.deletePendingFetch(due.runId, due.generation);
      return;
    }
    if (!isCurrent()) return;
    if (
      !response.ok &&
      response.code === "shop_rate_limited" &&
      response.source === "local_gate"
    ) {
      const nextReady = Date.now() + response.retryAfterMs;
      const nextMorning = quietHoursEndAt(nextReady);
      this.shop.schedulePendingFetch({
        ...due,
        readyAt: nextMorning ? Math.max(nextReady, nextMorning) : nextReady,
      });
      return;
    }
    this.shop.recordPacedFetch(Date.now(), ALARM_FETCH_PACE_MS);
    const cached: PrefetchedShopFetch = {
      runId: due.runId,
      generation: due.generation,
      requestKey: shopSearchCacheKey(due.request),
      fetchedAt,
      lastWakeAt: Date.now(),
      response,
    };
    if (this.shop.savePrefetched(cached)) {
      await this.enqueueRunWake(due.runId);
    }
  }

  /** Deadlines the alarm wakes for: due pages behind the gate and pace, and Run wakes. */
  alarmCandidates(now: number): number[] {
    const gateWait = this.host.store.retryAfterMs(now);
    const minFetchAt = Math.max(
      gateWait > 0 ? now + gateWait : 0,
      this.shop.nextAllowedAtMs(),
    );
    const candidates = this.shop
      .listPendingFetches()
      .map((entry) => Math.max(entry.readyAt, minFetchAt));
    for (const entry of this.shop.listPrefetched()) {
      if (now - entry.fetchedAt > PREFETCH_TTL_MS) continue;
      candidates.push(
        entry.lastWakeAt > 0
          ? entry.lastWakeAt + PREFETCH_WAKE_RETRY_MS
          : now + PREFETCH_WAKE_RETRY_MS,
      );
    }
    return candidates;
  }

  private async deliverStalePrefetched(now: number) {
    for (const entry of this.shop.listPrefetched()) {
      if (now - entry.fetchedAt > PREFETCH_TTL_MS) {
        this.shop.deletePrefetched(entry.runId, entry.generation);
        continue;
      }
      if (now - entry.lastWakeAt >= PREFETCH_WAKE_RETRY_MS) {
        this.shop.updatePrefetched({ ...entry, lastWakeAt: now });
        await this.enqueueRunWake(entry.runId);
      }
    }
  }

  private enqueueRunWake(runId: string) {
    return this.host.enqueue({
      version: BACKGROUND_JOB_MESSAGE_VERSION,
      kind: "run_step",
      runId,
      purpose: "shop_sync",
      reason: "shop_prefetch",
    });
  }
}
