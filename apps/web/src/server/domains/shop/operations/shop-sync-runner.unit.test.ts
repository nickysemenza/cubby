import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vitest";

import { householdDateTime, householdLocalDate } from "~/lib/household-date";
import type {
  PendingCommitRecord,
  RunActorHost,
  RunMetaSnapshot,
} from "~/server/machinery/run/host";
import {
  executeShopSyncTurn,
  registerShopSyncDomainPorts,
} from "~/server/machinery/run/shop-sync-runner";

import type { ShopOrders, ShopOrderSearch, ShopRead } from "../policy/read";
import { shopSearchCacheKey } from "../repo/account-store";
import type { ShopAccountRpc } from "./rpc";

const PARTY_ID = "11111111-1111-4111-8111-111111111111";
const RUN_ID = "22222222-2222-4222-8222-222222222222";
const USER_ID = "user-synthetic-1";

function createTestHost(overrides?: {
  mode?: "incremental" | "backfill";
  from?: string;
  to?: string;
  memberRequested?: boolean;
  generation?: number;
  initialCursor?: unknown;
  initialFetchBuffer?: { requestKey: string; page: ShopRead<ShopOrders> };
  initialPendingCommits?: PendingCommitRecord[];
  account?: Partial<
    Pick<
      ShopAccountRpc,
      | "searchOrders"
      | "schedulePendingFetch"
      | "consumePrefetchedOrders"
      | "cancelPendingFetch"
    >
  >;
}) {
  const cursors = new Map<string, unknown>();
  if (overrides?.initialCursor !== undefined) {
    cursors.set("main", overrides.initialCursor);
  }
  const buffers = new Map<number, { requestKey: string; page: unknown }>();
  if (overrides?.initialFetchBuffer) {
    buffers.set(1, overrides.initialFetchBuffer);
  }
  const pending: PendingCommitRecord[] = [
    ...(overrides?.initialPendingCommits ?? []),
  ];
  let commitSeqNext = pending.length
    ? Math.max(...pending.map((p) => p.seq)) + 1
    : 1;
  let commitSeqLanded = 0;

  const searchOrders = vi.fn<ShopAccountRpc["searchOrders"]>(
    overrides?.account?.searchOrders ??
      (async () => ({
        ok: true,
        data: {
          orders: [],
          shipments: [],
          pagination: { has_next_page: false },
        },
      })),
  );
  const schedulePendingFetch = vi.fn<ShopAccountRpc["schedulePendingFetch"]>(
    overrides?.account?.schedulePendingFetch ?? (async () => {}),
  );
  const consumePrefetchedOrders = vi.fn<
    ShopAccountRpc["consumePrefetchedOrders"]
  >(overrides?.account?.consumePrefetchedOrders ?? (async () => null));
  const cancelPendingFetch = vi.fn<ShopAccountRpc["cancelPendingFetch"]>(
    overrides?.account?.cancelPendingFetch ?? (async () => {}),
  );

  const withDatabase = vi.fn(async () => {
    throw new Error("withDatabase should not be called in zero-Neon wait path");
  });

  const meta: RunMetaSnapshot = {
    runId: RUN_ID,
    purpose: "shop_sync",
    generation: overrides?.generation ?? 1,
    trigger: overrides?.memberRequested === false ? "scheduled" : "manual",
    memberRequested: overrides?.memberRequested ?? true,
    status: "running",
    waitCause: null,
    gateKey: null,
    retryAtMs: null,
    attempts: 0,
    lastError: null,
    commitSeqLanded,
    commitSeqNext,
    cancelRequestedAtMs: null,
    confirmDeadlineMs: null,
    input: {
      kind: "shop_sync",
      mode: overrides?.mode ?? "incremental",
      from: overrides?.from ?? "2026-09-01",
      to: overrides?.to ?? "2026-09-05",
      ledgerPartyId: PARTY_ID,
      actorUserId: USER_ID,
      channel: "web",
    },
    createdAtMs: Date.now(),
    updatedAtMs: Date.now(),
  };

  const writeFetchBuffer = vi.fn(
    (seq: number, requestKey: string, page: unknown) => {
      buffers.set(seq, { requestKey, page });
    },
  );
  const clearFetchBuffer = vi.fn((seq?: number) => {
    if (seq === undefined) buffers.clear();
    else buffers.delete(seq);
  });

  const host: RunActorHost = {
    env: fromPartial<Env>({
      SHOP_ACCOUNT: {
        getByName: () =>
          fromPartial({
            searchOrders,
            schedulePendingFetch,
            consumePrefetchedOrders,
            cancelPendingFetch,
          }),
      },
    }),
    get meta() {
      return { ...meta, commitSeqLanded, commitSeqNext };
    },
    readCursor<T>(stepKey: string): T | null {
      return (cursors.get(stepKey) as T | undefined) ?? null;
    },
    writeCursor(stepKey: string, cursor: unknown) {
      cursors.set(stepKey, cursor);
    },
    readFetchBuffer<T>(seq: number) {
      return (
        (buffers.get(seq) as { requestKey: string; page: T } | undefined) ??
        null
      );
    },
    writeFetchBuffer,
    clearFetchBuffer,
    readPendingCommits() {
      return pending.filter((p) => p.state === "pending");
    },
    stageCommit(input) {
      const seq = commitSeqNext++;
      pending.push({
        seq,
        kind: input.kind,
        payload: input.payload,
        state: "pending",
        attempts: 0,
        appendedAtMs: Date.now(),
        committedAtMs: null,
        result: null,
      });
      if (input.cursorUpdate) {
        cursors.set(input.cursorUpdate.stepKey, input.cursorUpdate.cursor);
      }
      return { seq, expectedCommitSeq: seq - 1 };
    },
    markCommitLanded(seq, result) {
      const item = pending.find((p) => p.seq === seq);
      if (item) {
        item.state = "committed";
        item.committedAtMs = Date.now();
        item.result = result ?? null;
      }
      commitSeqLanded = Math.max(commitSeqLanded, seq);
    },
    markCommitFencedOut(seq) {
      const item = pending.find((p) => p.seq === seq);
      if (item) item.state = "fenced_out";
    },
    bumpPendingCommitAttempts(seq) {
      const item = pending.find((p) => p.seq === seq);
      if (item) item.attempts++;
    },
    recordDirectCommitLanded(seq) {
      commitSeqLanded = Math.max(commitSeqLanded, seq);
    },
    adoptGeneration(generation) {
      meta.generation = Math.max(meta.generation, generation);
    },
    appendStepLog() {},
    isCancelled: () => false,
    withDatabase,
  };

  return {
    host,
    cursors,
    buffers,
    pending,
    withDatabase,
    writeFetchBuffer,
    clearFetchBuffer,
    searchOrders,
    schedulePendingFetch,
    consumePrefetchedOrders,
    cancelPendingFetch,
  };
}

describe("executeShopSyncTurn (Ship 2 RunDO runner)", () => {
  it("parks rate-limited fetches in ShopAccountDO with host='run' and ZERO Neon wake", async () => {
    const t = createTestHost({
      mode: "backfill",
      from: "2026-09-01",
      to: "2026-09-05",
      generation: 2,
      account: {
        searchOrders: async () => ({
          ok: false,
          code: "shop_rate_limited",
          source: "upstream_tool",
          retryAfterMs: 60_000,
          detail: "Synthetic quota exceeded",
        }),
      },
    });

    const before = Date.now();
    const outcome = await executeShopSyncTurn(t.host);

    expect(t.withDatabase).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({
      kind: "wait",
      cause: "rate_limited",
      gateKey: `shop:${PARTY_ID}`,
    });
    expect(t.schedulePendingFetch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        runId: RUN_ID,
        generation: 2,
        mode: "backfill",
      }),
    );
    expect(
      t.schedulePendingFetch.mock.calls[0]?.[0].readyAt,
    ).toBeGreaterThanOrEqual(before + 65_000);
    expect(t.cursors.get("main")).toMatchObject({
      from: "2026-09-01",
      to: "2026-09-05",
      counts: { upstream429Count: 1, localDeferralCount: 0 },
      lastRateLimit: {
        source: "upstream_tool",
        retryAfterMs: 60_000,
        detail: "Synthetic quota exceeded",
      },
    });
  });

  it("defers routine runs during quiet hours with host='run' and ZERO Neon or Shop API calls", async () => {
    const clock = Symbol.for("cubby.test.admission-clock-offset");
    const holder = globalThis as { [clock]?: number };
    holder[clock] =
      householdDateTime(householdLocalDate(), 1 * 60).getTime() - Date.now();
    try {
      const t = createTestHost({
        mode: "incremental",
        memberRequested: false,
      });

      const outcome = await executeShopSyncTurn(t.host);

      expect(outcome).toMatchObject({
        kind: "wait",
        cause: "quiet_hours",
        gateKey: `shop:${PARTY_ID}`,
      });
      expect(t.searchOrders).not.toHaveBeenCalled();
      expect(t.consumePrefetchedOrders).not.toHaveBeenCalled();
      expect(t.withDatabase).not.toHaveBeenCalled();
      expect(t.schedulePendingFetch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          runId: RUN_ID,
        }),
      );
    } finally {
      delete holder[clock];
    }
  });

  it("persists consumed prefetched pages into fetch_buffer immediately (S6) and replays buffered pages without re-fetching", async () => {
    const request: ShopOrderSearch = {
      filters: {
        status: "all",
        date: { from: "2026-09-01", to: "2026-09-01" },
      },
      pagination: { limit: 10 },
    };
    const prefetchedResponse: ShopRead<ShopOrders> = {
      ok: false,
      code: "shop_rate_limited",
      source: "local_gate",
      retryAfterMs: 30_000,
    };

    const t = createTestHost({
      mode: "backfill",
      from: "2026-09-01",
      to: "2026-09-01",
      account: {
        consumePrefetchedOrders: async () => prefetchedResponse,
      },
    });

    await executeShopSyncTurn(t.host);

    // Persisted immediately upon consume, then cleared once handled.
    expect(t.writeFetchBuffer).toHaveBeenCalledWith(
      1,
      shopSearchCacheKey(request),
      prefetchedResponse,
    );
    expect(t.clearFetchBuffer).toHaveBeenCalledWith(1);
    expect(t.searchOrders).not.toHaveBeenCalled();
    expect(t.withDatabase).not.toHaveBeenCalled();

    // When a matching fetch_buffer entry already exists (e.g. crash before handling),
    // the next turn uses it directly without calling ShopAccountDO.
    const t2 = createTestHost({
      mode: "backfill",
      from: "2026-09-01",
      to: "2026-09-01",
      initialFetchBuffer: {
        requestKey: shopSearchCacheKey(request),
        page: prefetchedResponse,
      },
    });
    const outcome2 = await executeShopSyncTurn(t2.host);
    expect(outcome2).toMatchObject({ kind: "wait", cause: "rate_limited" });
    expect(t2.consumePrefetchedOrders).not.toHaveBeenCalled();
    expect(t2.searchOrders).not.toHaveBeenCalled();
    expect(t2.withDatabase).not.toHaveBeenCalled();
  });

  it("bisects rejected multi-day windows and skips single-day rejections with ZERO Neon wake", async () => {
    const t = createTestHost({
      mode: "backfill",
      from: "2026-09-01",
      to: "2026-09-04",
      account: {
        searchOrders: async () => ({
          ok: false,
          code: "upstream_response_rejected",
          detail: "synthetic malformed order",
        }),
      },
    });

    // Multi-day window bisects to [2026-09-01, 2026-09-02] with zero Neon calls.
    const bisect = await executeShopSyncTurn(t.host);
    expect(bisect.kind).toBe("wait");
    expect(t.cursors.get("main")).toEqual({
      from: "2026-09-01",
      to: "2026-09-02",
    });
    expect(t.withDatabase).not.toHaveBeenCalled();

    // Single day first rejection sets rejectedOnce=true.
    t.cursors.set("main", { from: "2026-09-02", to: "2026-09-02" });
    const retryOnce = await executeShopSyncTurn(t.host);
    expect(retryOnce.kind).toBe("wait");
    expect(t.cursors.get("main")).toEqual({
      from: "2026-09-02",
      to: "2026-09-02",
      rejectedOnce: true,
    });

    // Single day second rejection skips to [2026-09-03, 2026-09-04].
    const skipped = await executeShopSyncTurn(t.host);
    expect(skipped.kind).toBe("wait");
    expect(t.cursors.get("main")).toEqual({
      from: "2026-09-03",
      to: "2026-09-04",
      skippedDays: [{ day: "2026-09-02", detail: "synthetic malformed order" }],
    });
    expect(t.withDatabase).not.toHaveBeenCalled();
  });

  it("drains staged pending commits before calling ShopAccountDO after a crash", async () => {
    registerShopSyncDomainPorts({
      intakeShopOrder: async () => ({ purchaseId: null }),
      attachShopOrderLineThumbnails: async () => {},
    });

    const t = createTestHost({
      mode: "backfill",
      from: "2026-09-01",
      to: "2026-09-01",
      initialPendingCommits: [
        {
          seq: 1,
          kind: "shop_complete",
          payload: {},
          state: "pending",
          attempts: 0,
          appendedAtMs: Date.now(),
          committedAtMs: null,
          result: null,
        },
      ],
    });
    // Simulate a database fence-miss (already_landed) handled cleanly on drain.
    t.withDatabase.mockImplementationOnce(
      async () => ({ kind: "already_landed" as const }) as never,
    );

    const outcome = await executeShopSyncTurn(t.host);
    expect(outcome).toEqual({
      kind: "terminal",
      status: "completed",
      neonTerminalConfirmed: true,
    });
    expect(t.consumePrefetchedOrders).not.toHaveBeenCalled();
    expect(t.searchOrders).not.toHaveBeenCalled();
    expect(t.withDatabase).toHaveBeenCalledTimes(1);
    expect(t.cancelPendingFetch).toHaveBeenCalledWith(RUN_ID, 1);
  });

  it("stages one fenced commit per order/shipment in a page so each transaction stays short", async () => {
    registerShopSyncDomainPorts({
      intakeShopOrder: async () => ({ purchaseId: null }),
      attachShopOrderLineThumbnails: async () => {},
    });

    const t = createTestHost({
      mode: "backfill",
      from: "2026-09-01",
      to: "2026-09-01",
      account: {
        searchOrders: async () => ({
          ok: true,
          data: {
            orders: [
              { id: "synthetic-order-1", source: "email", label: "Order 1" },
              { id: "synthetic-order-2", source: "email", label: "Order 2" },
            ],
            shipments: [{ id: "synthetic-shipment-1", label: "USPS" }],
            pagination: { has_next_page: false },
          },
        }),
      },
    });
    t.withDatabase.mockImplementation(async () => {
      const next = t.pending.find((p) => p.state === "pending");
      if (next) t.host.markCommitLanded(next.seq, { outcome: "advanced" });
      return { kind: "advanced" as const, thumbnailTasks: [] } as never;
    });

    const first = await executeShopSyncTurn(t.host);
    expect(first).toEqual({
      kind: "continue",
      detail: "drain_next_pending_commit",
    });
    expect(t.pending).toHaveLength(3);
    expect(t.pending.map((p) => p.state)).toEqual([
      "committed",
      "pending",
      "pending",
    ]);
    expect(t.pending[0]?.payload).toMatchObject({
      writeReceipt: false,
      completeRun: false,
    });
    expect(t.pending[2]?.payload).toMatchObject({
      writeReceipt: true,
      completeRun: true,
    });

    const second = await executeShopSyncTurn(t.host);
    expect(second).toEqual({
      kind: "continue",
      detail: "drain_next_pending_commit",
    });
    expect(t.searchOrders).toHaveBeenCalledTimes(1);

    const third = await executeShopSyncTurn(t.host);
    expect(third).toEqual({
      kind: "terminal",
      status: "completed",
      neonTerminalConfirmed: true,
    });
    expect(t.searchOrders).toHaveBeenCalledTimes(1);
    expect(t.withDatabase).toHaveBeenCalledTimes(3);
  });

  it("terminates incremental sync cleanly on a perpetually rejected day and records skippedDays without looping", async () => {
    registerShopSyncDomainPorts({
      intakeShopOrder: async () => ({ purchaseId: null }),
      attachShopOrderLineThumbnails: async () => {},
    });

    const t = createTestHost({
      mode: "incremental",
      from: "2026-09-01",
      to: "2026-09-02",
      generation: 3,
      account: {
        searchOrders: async () => ({
          ok: false,
          code: "upstream_response_rejected",
          detail: "synthetic upstream rejection",
        }),
      },
    });
    t.withDatabase.mockImplementation(async () => {
      const next = t.pending.find((p) => p.state === "pending");
      if (next) t.host.markCommitLanded(next.seq, { outcome: "advanced" });
      return { kind: "advanced" as const, thumbnailTasks: [] } as never;
    });

    // Turn 1: unbounded in_progress rejected -> falls back to bounded recent: true.
    const t1 = await executeShopSyncTurn(t.host);
    expect(t1).toEqual({
      kind: "continue",
      detail: "fallback_to_recent_window",
    });
    expect(t.cursors.get("main")).toMatchObject({
      from: "2026-09-01",
      to: "2026-09-02",
      recent: true,
    });
    expect(t.consumePrefetchedOrders).toHaveBeenCalledWith(
      RUN_ID,
      expect.any(Object),
      3,
    );

    // Turn 2: bounded 2-day window rejected -> bisects to 2026-09-01 while preserving recent: true.
    const t2 = await executeShopSyncTurn(t.host);
    expect(t2).toEqual({ kind: "continue", detail: "bisect_rejected_window" });
    expect(t.cursors.get("main")).toMatchObject({
      from: "2026-09-01",
      to: "2026-09-01",
      recent: true,
    });

    // Turn 3: single day rejected once -> marks rejectedOnce AND preserves recent: true.
    const t3 = await executeShopSyncTurn(t.host);
    expect(t3).toMatchObject({ kind: "wait", detail: "retry_rejected_day" });
    expect(t.cursors.get("main")).toMatchObject({
      from: "2026-09-01",
      to: "2026-09-01",
      recent: true,
      rejectedOnce: true,
    });

    // Turn 4: single day rejected twice -> records 2026-09-01 in skippedDays and advances to 2026-09-02 with recent: true.
    const t4 = await executeShopSyncTurn(t.host);
    expect(t4).toEqual({ kind: "continue", detail: "skip_rejected_day" });
    expect(t.cursors.get("main")).toMatchObject({
      from: "2026-09-02",
      to: "2026-09-02",
      recent: true,
      skippedDays: [
        { day: "2026-09-01", detail: "synthetic upstream rejection" },
      ],
    });

    // Turn 5: final day rejected once -> waits for retry with recent: true + skippedDays preserved.
    const t5 = await executeShopSyncTurn(t.host);
    expect(t5).toMatchObject({ kind: "wait", detail: "retry_rejected_day" });
    expect(t.cursors.get("main")).toMatchObject({
      from: "2026-09-02",
      to: "2026-09-02",
      recent: true,
      rejectedOnce: true,
      skippedDays: [
        { day: "2026-09-01", detail: "synthetic upstream rejection" },
      ],
    });

    // Turn 6: final day rejected twice -> stages shop_complete with both skippedDays and terminates!
    const t6 = await executeShopSyncTurn(t.host);
    expect(t6).toEqual({
      kind: "terminal",
      status: "completed",
      neonTerminalConfirmed: true,
    });
    expect(t.pending).toHaveLength(1);
    expect(t.pending[0]).toMatchObject({
      kind: "shop_complete",
      payload: {
        skippedDays: [
          { day: "2026-09-01", detail: "synthetic upstream rejection" },
          { day: "2026-09-02", detail: "synthetic upstream rejection" },
        ],
        provenCoveredThrough: null,
      },
    });
  });
});
