import {
  isFullHistoryShopBackfill,
  shopSyncInput,
} from "@cubby/schemas/run-fields";
import { describe, expect, it } from "vite-plus/test";

import {
  buildShopSearchRequest,
  isShopAuthError,
  isShopExpiredCursorDetail,
  mergeUnresolvedSamples,
  minPlacedAtIso,
  parseFullHistoryPagination,
  planNextShopCursor,
  resolveShopSyncState,
} from "./shop-sync-helpers";

describe("shopSyncInput schema", () => {
  it("accepts undated full-history backfills only when scope is all", () => {
    const parsed = shopSyncInput.parse({
      kind: "shop_sync",
      mode: "backfill",
      scope: "all",
    });
    expect(isFullHistoryShopBackfill(parsed)).toBe(true);
    expect(parsed.from).toBeUndefined();
    expect(parsed.to).toBeUndefined();
  });

  it("preserves legacy dated backfills, incremental, and tracking inputs", () => {
    const dated = shopSyncInput.parse({
      kind: "shop_sync",
      mode: "backfill",
      from: "2026-01-01",
      to: "2026-06-01",
    });
    expect(isFullHistoryShopBackfill(dated)).toBe(false);
    expect(
      shopSyncInput.safeParse({
        kind: "shop_sync",
        mode: "incremental",
        from: "2026-09-01",
        to: "2026-09-14",
      }).success,
    ).toBe(true);
    expect(
      shopSyncInput.safeParse({
        kind: "shop_sync",
        mode: "tracking",
        from: "2026-09-14",
        to: "2026-09-14",
      }).success,
    ).toBe(true);
  });

  it("rejects invalid scope/date combinations", () => {
    expect(
      shopSyncInput.safeParse({
        kind: "shop_sync",
        mode: "backfill",
        scope: "all",
        from: "2026-01-01",
        to: "2026-06-01",
      }).success,
    ).toBe(false);
    expect(
      shopSyncInput.safeParse({
        kind: "shop_sync",
        mode: "incremental",
        scope: "all",
      }).success,
    ).toBe(false);
    expect(
      shopSyncInput.safeParse({
        kind: "shop_sync",
        mode: "backfill",
      }).success,
    ).toBe(false);
    expect(
      shopSyncInput.safeParse({
        kind: "shop_sync",
        mode: "backfill",
        from: "2026-06-02",
        to: "2026-06-01",
      }).success,
    ).toBe(false);
  });
});

describe("buildShopSearchRequest", () => {
  it("builds undated status=all requests for full-history backfill", () => {
    const first = buildShopSearchRequest("backfill", { scope: "all" });
    expect(first).toEqual({
      filters: { status: "all" },
      pagination: { limit: 10 },
    });
    const next = buildShopSearchRequest("backfill", {
      scope: "all",
      cursor: "cur-2",
    });
    expect(next).toEqual({
      filters: { status: "all" },
      pagination: { limit: 10, cursor: "cur-2" },
    });
  });

  it("preserves dated windows for explicit backfill and incremental, and in_progress for tracking", () => {
    expect(
      buildShopSearchRequest("backfill", {
        from: "2026-01-01",
        to: "2026-01-14",
      }),
    ).toEqual({
      filters: {
        status: "all",
        date: { from: "2026-01-01", to: "2026-01-14" },
      },
      pagination: { limit: 10 },
    });
    expect(
      buildShopSearchRequest("tracking", {
        from: "2026-09-14",
        to: "2026-09-14",
        recent: false,
      }),
    ).toEqual({
      filters: { status: "in_progress" },
      pagination: { limit: 10 },
    });
  });
});

describe("parseFullHistoryPagination", () => {
  it("completes ONLY on explicit has_next_page: false", () => {
    expect(parseFullHistoryPagination({ has_next_page: false }, "c1")).toEqual({
      kind: "exhausted",
    });
    expect(
      parseFullHistoryPagination(
        { has_next_page: true, cursor: "c2" },
        undefined,
      ),
    ).toEqual({ kind: "next", cursor: "c2" });
    expect(
      parseFullHistoryPagination(
        { has_next_page: true, end_cursor: "c3" },
        "c2",
      ),
    ).toEqual({ kind: "next", cursor: "c3" });
  });

  it("rejects missing, malformed, empty, and repeated cursors without exhausting", () => {
    expect(parseFullHistoryPagination(undefined, undefined)).toMatchObject({
      kind: "invalid",
      reason: "missing_pagination",
    });
    expect(parseFullHistoryPagination({}, undefined)).toMatchObject({
      kind: "invalid",
      reason: "missing_pagination",
    });
    expect(
      parseFullHistoryPagination({ has_next_page: "false" }, undefined),
    ).toMatchObject({
      kind: "invalid",
      reason: "missing_pagination",
    });
    expect(
      parseFullHistoryPagination({ has_next_page: true, cursor: "   " }, "c1"),
    ).toMatchObject({
      kind: "invalid",
      reason: "missing_cursor",
    });
    expect(
      parseFullHistoryPagination({ has_next_page: true, cursor: "c1" }, "c1"),
    ).toMatchObject({
      kind: "invalid",
      reason: "repeated_cursor",
    });
  });
});

describe("Shop sync helpers", () => {
  it("tracks oldestPlacedAt monotonically without fabricating dates", () => {
    expect(minPlacedAtIso(null, [null, null])).toBeNull();
    expect(
      minPlacedAtIso(null, [
        new Date("2026-05-01T10:00:00Z"),
        new Date("2024-03-15T08:30:00Z"),
      ]),
    ).toBe("2024-03-15T08:30:00.000Z");
    expect(
      minPlacedAtIso("2024-03-15T08:30:00.000Z", [
        new Date("2025-01-01T00:00:00Z"),
      ]),
    ).toBe("2024-03-15T08:30:00.000Z");
  });

  it("resets expired cursor and traversal counts/summary cleanly on resume while preserving rate-limit counters", () => {
    const resumed = resolveShopSyncState(
      { kind: "shop_sync", mode: "backfill", scope: "all" },
      {
        scope: "all",
        cursor: "stale-cursor",
        cursorExpired: true,
        consecutiveFailures: 4,
        cursorResets: 1,
        counts: {
          pagesFetched: 25,
          nativeOrders: 200,
          emailOrders: 10,
          standaloneShipments: 5,
          upstream429Count: 3,
          localDeferralCount: 4,
        },
        oldestPlacedAt: "2024-03-15T08:30:00.000Z",
      },
      {
        pagesFetched: 25,
        nativeOrders: 200,
        emailOrders: 10,
        standaloneShipments: 5,
        upstream429Count: 3,
        localDeferralCount: 4,
        unresolvedOrders: 2,
        oldestPlacedAt: "2024-03-15T08:30:00.000Z",
        lastPageAt: "2026-12-26T18:00:00.000Z",
      },
    );
    expect(resumed.page).toEqual({
      scope: "all",
      counts: {
        pagesFetched: 0,
        nativeOrders: 0,
        emailOrders: 0,
        standaloneShipments: 0,
        upstream429Count: 3,
        localDeferralCount: 4,
      },
    });
    expect(resumed.priorSummary).toEqual({
      pagesFetched: 0,
      nativeOrders: 0,
      emailOrders: 0,
      standaloneShipments: 0,
      upstream429Count: 3,
      localDeferralCount: 4,
      unresolvedOrders: 0,
      oldestPlacedAt: null,
      lastPageAt: null,
    });
  });

  it("classifies auth and expired-cursor errors and bounds unresolved samples", () => {
    expect(
      isShopAuthError(new Error("Shop authorization expired. Connect again.")),
    ).toBe(true);
    expect(isShopAuthError(new Error("Shop HTTP 400: invalid_grant"))).toBe(
      true,
    );
    expect(isShopAuthError(new Error("Shop HTTP 503"))).toBe(false);

    expect(isShopExpiredCursorDetail("Pagination cursor expired")).toBe(true);
    expect(isShopExpiredCursorDetail("Invalid cursor token")).toBe(true);
    expect(isShopExpiredCursorDetail("Upstream timeout")).toBe(false);

    const samples = Array.from({ length: 15 }, (_, i) => ({
      shopOrder: `SHO-${String(i).padStart(4, "0")}`,
      sellerName: `Seller ${i}`,
      reason: "Ambiguous vendor",
    }));
    const merged = mergeUnresolvedSamples(undefined, samples);
    expect(merged).toHaveLength(10);
    expect(merged?.[0]?.shopOrder).toBe("SHO-0005");
    expect(merged?.at(-1)?.shopOrder).toBe("SHO-0014");

    expect(
      mergeUnresolvedSamples(undefined, [
        {
          shopOrder: "raw\0-id",
          sellerName: "Bad\0Seller",
          reason: "bad\0reason?key=secret",
        },
      ]),
    ).toEqual([
      {
        shopOrder: "raw-id",
        sellerName: "BadSeller",
        reason: "badreason",
      },
    ]);
  });

  it("clears cursorResets once a restarted traversal progresses past prior expiry depth", () => {
    const baseInput = {
      parsedInput: {
        kind: "shop_sync" as const,
        mode: "backfill" as const,
        scope: "all" as const,
      },
      page: {
        scope: "all" as const,
        cursor: "cur-2",
        cursorResets: 1,
        lastCursorResetPages: 2,
      },
      windowOrderIds: [],
      oldestPlacedAt: "2024-01-01T00:00:00.000Z",
      pageNowIso: "2026-12-26T20:00:00.000Z",
      rawPagination: { has_next_page: true, cursor: "cur-3" },
      fullHistoryExhausted: false,
      fullHistoryNextCursor: "cur-3",
    };

    const atPriorDepth = planNextShopCursor({
      ...baseInput,
      counts: {
        pagesFetched: 2,
        nativeOrders: 20,
        emailOrders: 0,
        standaloneShipments: 0,
        upstream429Count: 0,
        localDeferralCount: 0,
      },
    });
    expect(atPriorDepth.nextCursor).toMatchObject({
      scope: "all",
      cursor: "cur-3",
      cursorResets: 1,
      lastCursorResetPages: 2,
    });

    const beyondPriorDepth = planNextShopCursor({
      ...baseInput,
      counts: {
        pagesFetched: 3,
        nativeOrders: 30,
        emailOrders: 0,
        standaloneShipments: 0,
        upstream429Count: 0,
        localDeferralCount: 0,
      },
    });
    expect(beyondPriorDepth.nextCursor).toMatchObject({
      scope: "all",
      cursor: "cur-3",
    });
    expect(
      (beyondPriorDepth.nextCursor as Record<string, unknown>).cursorResets,
    ).toBeUndefined();
    expect(
      (beyondPriorDepth.nextCursor as Record<string, unknown>)
        .lastCursorResetPages,
    ).toBeUndefined();
  });
});
