import type { RunId } from "@cubby/schemas/identifiers";
import { shopSyncScope } from "@cubby/schemas/run-fields";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { memberImportWorld } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import {
  intakeShopOrder,
  retainUnresolvedShopOrder,
} from "~/domains/shop/server/operations/order-intake";
import {
  recoverStrandedShopBackfills,
  resumeAuthPausedShopSyncs,
  runDirectShopDiscovery,
  startShopSync,
} from "~/domains/shop/server/operations/sync";
import { mapShopOrder } from "~/domains/shop/server/policy/order";
import { shopOrderFixture } from "~/domains/shop/server/policy/order.fixtures";
import type {
  ShopOrders,
  ShopOrderSearch,
  ShopPendingFetchInput,
  ShopPrefetchState,
  ShopRead,
} from "~/domains/shop/server/policy/read";
import { setCfEnv, withCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import {
  purchase,
  run as runTable,
  shopOrder,
  shopSyncWindowReceipt,
  vendor,
} from "~/server/db/schema";
import type { ExternalAccountRpc } from "~/server/generic/external-account/rpc";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import { executeRunStepJob } from "./run-step-executor";

const ctx = withTestDb();
afterEach(() => setCfEnv(undefined));

function makeShopTestEnv(options: {
  searchOrders: (
    request: ShopOrderSearch,
    opts?: { paced?: boolean },
  ) => Promise<ShopRead<ShopOrders>>;
  consumePrefetchedOrders?: (
    runId: string,
    request: ShopOrderSearch,
    generation?: number,
  ) => Promise<ShopPrefetchState>;
  connected?: () => boolean;
  issue?: () => string | null;
}) {
  const scheduled: ShopPendingFetchInput[] = [];
  const cancelled: Array<{ runId: string; generation?: number }> = [];
  const queued: unknown[] = [];
  const searchRequests: ShopOrderSearch[] = [];

  const stub = fromPartial<ExternalAccountRpc>({
    status: async () => ({
      connected: options.connected?.() ?? true,
      authMode: (options.connected?.() ?? true) ? "device" : null,
      accountEmail:
        (options.connected?.() ?? true) ? "shop@example.test" : null,
      issue: options.issue?.() ?? null,
      retryAfterMs: 0,
      device: null,
    }),
    consumePrefetchedOrders: async (
      runId: string,
      request: ShopOrderSearch,
      generation?: number,
    ) =>
      options.consumePrefetchedOrders
        ? options.consumePrefetchedOrders(runId, request, generation)
        : ({ state: "none" } as const),
    searchOrders: async (
      request: ShopOrderSearch,
      opts?: { paced?: boolean },
    ) => {
      searchRequests.push(request);
      return options.searchOrders(request, opts);
    },
    schedulePendingFetch: async (input: ShopPendingFetchInput) => {
      scheduled.push(input);
    },
    cancelPendingFetch: async (runId: string, generation?: number) => {
      cancelled.push({ runId, generation });
    },
  });

  const env = fromPartial<Env>({
    EXTERNAL_ACCOUNT: {
      getByName: () => stub,
    },
    BACKGROUND_QUEUE: {
      send: async (body: unknown) => {
        queued.push(body);
      },
      sendBatch: async (batch: Iterable<{ body: unknown }>) => {
        for (const item of batch) queued.push(item.body);
      },
    },
  });

  return { env, scheduled, cancelled, queued, searchRequests };
}

function syntheticOrder(overrides: {
  id: string;
  placedAt: string;
  sellerName: string;
  sellerDomain: string;
  shopifyShopId: string;
  shopifyOrderId: string;
}) {
  const base = shopOrderFixture();
  return {
    ...base,
    id: overrides.id,
    placed_at: overrides.placedAt,
    shopify_order_id: overrides.shopifyOrderId,
    shopify_shop_id: overrides.shopifyShopId,
    permalink_url: `https://${overrides.sellerDomain}/orders/${overrides.id}`,
    seller: {
      ...base.seller,
      name: overrides.sellerName,
      domain: overrides.sellerDomain,
      myshopify_domain: `${overrides.shopifyShopId}.myshopify.com`,
      shopify_shop_id: overrides.shopifyShopId,
    },
  };
}

describe("executeRunStepJob shop_sync full-history backfill", () => {
  it("pages undated status=all to explicit exhaustion, persists counts and oldestPlacedAt, retains summary, and fabricates no dates or receipts", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const db = getDb(ctx.db);

    const pages: Record<string, ShopRead<ShopOrders>> = {
      __first__: {
        ok: true,
        data: {
          orders: [
            syntheticOrder({
              id: "syn-ord-1",
              placedAt: "2026-08-15T12:00:00Z",
              sellerName: "Synthetic North Goods",
              sellerDomain: "north-goods.example",
              shopifyShopId: "shop-north-1",
              shopifyOrderId: "ord-north-1",
            }),
            syntheticOrder({
              id: "syn-ord-2",
              placedAt: "2024-03-10T09:30:00Z",
              sellerName: "Synthetic South Supply",
              sellerDomain: "south-supply.example",
              shopifyShopId: "shop-south-2",
              shopifyOrderId: "ord-south-2",
            }),
          ],
          shipments: [],
          pagination: { has_next_page: true, cursor: "cur-page-2" },
        },
      },
      "cur-page-2": {
        ok: true,
        data: {
          orders: [
            syntheticOrder({
              id: "syn-ord-3",
              placedAt: "2021-11-02T15:45:00Z",
              sellerName: "Synthetic West Craft",
              sellerDomain: "west-craft.example",
              shopifyShopId: "shop-west-3",
              shopifyOrderId: "ord-west-3",
            }),
          ],
          shipments: [
            {
              id: "syn-ship-1",
              status: "delivered",
              tracking_number: "SYNTH-SHIP-101",
              carrier: "Synthetic Post",
            },
          ],
          pagination: { has_next_page: false },
        },
      },
    };

    const harness = makeShopTestEnv({
      searchOrders: async (req) =>
        pages[req.pagination?.cursor ?? "__first__"]!,
    });

    await withCfEnv(harness.env, async () => {
      const runId = await startShopSync(
        ctx.db,
        ctx.actor,
        party.id,
        "backfill",
      );
      const [created] = await db
        .select({ input: runTable.input })
        .from(runTable)
        .where(eq(runTable.id, runId));
      expect(created?.input).toEqual({
        kind: "shop_sync",
        mode: "backfill",
        scope: "all",
      });

      const step1 = await executeRunStepJob(ctx.db, {
        runId,
        purpose: "shop_sync",
      });
      expect(step1).toMatchObject({
        status: "waiting",
        detail: "shop_backfill_pace",
      });
      expect(harness.searchRequests[0]).toEqual({
        filters: { status: "all" },
        pagination: { limit: 10 },
      });
      expect(harness.scheduled).toHaveLength(1);
      expect(harness.scheduled[0]?.request).toEqual({
        filters: { status: "all" },
        pagination: { limit: 10, cursor: "cur-page-2" },
      });

      const [afterPage1] = await db
        .select({ status: runTable.status, progress: runTable.progress })
        .from(runTable)
        .where(eq(runTable.id, runId));
      expect(afterPage1?.status).toBe("running");
      expect(afterPage1?.progress).toMatchObject({
        shopStepSeq: 1,
        shopCursor: {
          scope: "all",
          cursor: "cur-page-2",
          oldestPlacedAt: "2024-03-10T09:30:00.000Z",
        },
        shopSummary: {
          pagesFetched: 1,
          nativeOrders: 2,
          emailOrders: 0,
          standaloneShipments: 0,
          unresolvedOrders: 0,
          oldestPlacedAt: "2024-03-10T09:30:00.000Z",
        },
      });
      // Must not persist unbounded order IDs or fabricated dates.
      const cursor1 = (afterPage1?.progress as Record<string, unknown>)
        ?.shopCursor as Record<string, unknown>;
      expect(cursor1.windowOrderIds).toBeUndefined();
      expect(cursor1.from).toBeUndefined();
      expect(cursor1.to).toBeUndefined();

      const step2 = await executeRunStepJob(ctx.db, {
        runId,
        purpose: "shop_sync",
      });
      expect(step2).toEqual({ status: "terminal", runStatus: "completed" });
      expect(harness.searchRequests[1]).toEqual({
        filters: { status: "all" },
        pagination: { limit: 10, cursor: "cur-page-2" },
      });

      const [completed] = await db
        .select({ status: runTable.status, progress: runTable.progress })
        .from(runTable)
        .where(eq(runTable.id, runId));
      expect(completed?.status).toBe("completed");
      const progress = completed?.progress as Record<string, unknown>;
      expect(progress.shopCursor).toBeUndefined();
      expect(progress.waitingUntil).toBeUndefined();
      expect(progress.provenCoveredThrough).toBeUndefined();
      expect(progress.shopSummary).toMatchObject({
        pagesFetched: 2,
        nativeOrders: 3,
        emailOrders: 0,
        standaloneShipments: 1,
        unresolvedOrders: 0,
        oldestPlacedAt: "2021-11-02T15:45:00.000Z",
      });
      // No fabricated dated window receipts for scope=all.
      expect(await db.select().from(shopSyncWindowReceipt)).toEqual([]);
      expect(await db.select().from(shopOrder)).toHaveLength(4);
    });
  });

  it("never completes on missing, malformed, or repeated pagination cursors and visibly pauses after bounded retries", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const db = getDb(ctx.db);

    const harness = makeShopTestEnv({
      searchOrders: async () => ({
        ok: true,
        data: {
          orders: [],
          shipments: [],
          pagination: { has_next_page: true, cursor: null },
        },
      }),
    });

    await withCfEnv(harness.env, async () => {
      const runId = await startShopSync(
        ctx.db,
        ctx.actor,
        party.id,
        "backfill",
      );
      for (let attempt = 1; attempt <= 3; attempt++) {
        const res = await executeRunStepJob(ctx.db, {
          runId,
          purpose: "shop_sync",
        });
        expect(res.status).toBe("waiting");
      }
      const fourth = await executeRunStepJob(ctx.db, {
        runId,
        purpose: "shop_sync",
      });
      expect(fourth).toEqual({
        status: "paused",
        detail: "shop_pagination_invalid",
      });
      const [row] = await db
        .select({
          status: runTable.status,
          failureCode: runTable.failureCode,
          dispatchError: runTable.dispatchError,
        })
        .from(runTable)
        .where(eq(runTable.id, runId));
      expect(row).toMatchObject({
        status: "paused",
        failureCode: "shop_pagination_invalid",
      });
      expect(row?.dispatchError).toMatch(/without a pagination cursor/);
    });
  });

  it("recovers an expired cursor once safely regardless of depth, resets counts/summary with no double-counting, and visibly pauses on repeat", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const db = getDb(ctx.db);
    let callCount = 0;

    const harness = makeShopTestEnv({
      searchOrders: async (req) => {
        callCount += 1;
        if (!req.pagination?.cursor) {
          return {
            ok: true,
            data: {
              orders: [
                syntheticOrder({
                  id: "syn-exp-1",
                  placedAt: "2025-05-01T12:00:00Z",
                  sellerName: "Synthetic Cursor Goods",
                  sellerDomain: "cursor-goods.example",
                  shopifyShopId: "shop-cur-1",
                  shopifyOrderId: "ord-cur-1",
                }),
              ],
              shipments: [],
              pagination: { has_next_page: true, cursor: `cur-${callCount}` },
            },
          };
        }
        return {
          ok: false,
          code: "upstream_response_rejected",
          detail: "Pagination cursor expired",
        };
      },
    });

    await withCfEnv(harness.env, async () => {
      const runId = await startShopSync(
        ctx.db,
        ctx.actor,
        party.id,
        "backfill",
      );
      // Simulate being deep into a traversal (25 pages fetched, 2 rate limits)
      // to confirm automatic recovery has no arbitrary 20-page ceiling and
      // resets traversal counts cleanly while keeping rate-limit counters.
      await db
        .update(runTable)
        .set({
          progress: {
            attempt: 1,
            shopStepSeq: 25,
            shopCursor: {
              scope: "all",
              cursor: "cur-deep-25",
              counts: {
                pagesFetched: 25,
                nativeOrders: 240,
                emailOrders: 10,
                standaloneShipments: 3,
                upstream429Count: 2,
                localDeferralCount: 1,
              },
              oldestPlacedAt: "2022-01-01T00:00:00.000Z",
            },
            shopSummary: {
              pagesFetched: 25,
              nativeOrders: 240,
              emailOrders: 10,
              standaloneShipments: 3,
              upstream429Count: 2,
              localDeferralCount: 1,
              unresolvedOrders: 1,
              oldestPlacedAt: "2022-01-01T00:00:00.000Z",
              lastPageAt: "2026-12-26T18:00:00.000Z",
            },
          },
        })
        .where(eq(runTable.id, runId));

      // First expired cursor -> resets cursor AND traversal counts/summary once cleanly
      const resetStep = await executeRunStepJob(ctx.db, {
        runId,
        purpose: "shop_sync",
      });
      expect(resetStep).toMatchObject({
        status: "waiting",
        detail: "shop_cursor_reset",
      });
      const [afterReset] = await db
        .select({ progress: runTable.progress })
        .from(runTable)
        .where(eq(runTable.id, runId));
      expect(afterReset?.progress).toMatchObject({
        shopCursor: { scope: "all", cursorResets: 1 },
        shopSummary: {
          pagesFetched: 0,
          nativeOrders: 0,
          emailOrders: 0,
          standaloneShipments: 0,
          unresolvedOrders: 0,
          upstream429Count: 2,
          localDeferralCount: 1,
          oldestPlacedAt: null,
        },
      });

      // Re-runs from page 1 -> fresh count is 1 page / 1 nativeOrder (no double-counting!)
      await executeRunStepJob(ctx.db, { runId, purpose: "shop_sync" });
      const [afterRestartPage1] = await db
        .select({ progress: runTable.progress })
        .from(runTable)
        .where(eq(runTable.id, runId));
      expect(afterRestartPage1?.progress).toMatchObject({
        shopSummary: {
          pagesFetched: 1,
          nativeOrders: 1,
          oldestPlacedAt: "2025-05-01T12:00:00.000Z",
        },
      });

      // Second expired cursor exhausts reset budget -> visibly pauses
      const pausedStep = await executeRunStepJob(ctx.db, {
        runId,
        purpose: "shop_sync",
      });
      expect(pausedStep).toEqual({
        status: "paused",
        detail: "shop_cursor_expired",
      });

      const [paused] = await db
        .select({
          status: runTable.status,
          failureCode: runTable.failureCode,
          progress: runTable.progress,
        })
        .from(runTable)
        .where(eq(runTable.id, runId));
      expect(paused?.status).toBe("paused");
      expect(paused?.failureCode).toBe("shop_cursor_expired");
      expect(paused?.progress).toMatchObject({
        shopCursor: { scope: "all", cursorExpired: true },
        shopSummary: {
          pagesFetched: 1,
          nativeOrders: 1,
          oldestPlacedAt: "2025-05-01T12:00:00.000Z",
        },
      });

      // Re-triggering backfill resumes the paused run and resets counts/summary for the new traversal.
      const resumedId = await startShopSync(
        ctx.db,
        ctx.actor,
        party.id,
        "backfill",
      );
      expect(resumedId).toBe(runId);
      const [resumed] = await db
        .select({ status: runTable.status, progress: runTable.progress })
        .from(runTable)
        .where(eq(runTable.id, runId));
      expect(resumed?.status).toBe("running");
      expect(resumed?.progress).toMatchObject({
        shopCursor: { scope: "all" },
        shopSummary: {
          pagesFetched: 0,
          nativeOrders: 0,
          unresolvedOrders: 0,
          upstream429Count: 2,
          localDeferralCount: 1,
          oldestPlacedAt: null,
        },
      });
      const resumedCursor = (resumed?.progress as Record<string, unknown>)
        ?.shopCursor as Record<string, unknown>;
      expect(resumedCursor.cursor).toBeUndefined();
      expect(resumedCursor.cursorExpired).toBeUndefined();
    });
  });

  it("prevents stale duplicate wakes from rewinding checkpoints via FOR UPDATE + CAS", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const db = getDb(ctx.db);

    let releaseFirstSearch!: () => void;
    const firstSearchBlocked = new Promise<void>((resolve) => {
      releaseFirstSearch = resolve;
    });
    let inFlight = 0;

    const harness = makeShopTestEnv({
      searchOrders: async (req): Promise<ShopRead<ShopOrders>> => {
        if (!req.pagination?.cursor) {
          inFlight += 1;
          if (inFlight === 1) {
            await firstSearchBlocked;
          }
          return {
            ok: true,
            data: {
              orders: [
                syntheticOrder({
                  id: "syn-cas-1",
                  placedAt: "2026-07-01T12:00:00Z",
                  sellerName: "Synthetic CAS Goods",
                  sellerDomain: "cas-goods.example",
                  shopifyShopId: "shop-cas-1",
                  shopifyOrderId: "ord-cas-1",
                }),
              ],
              shipments: [],
              pagination: { has_next_page: true, cursor: "cur-after-1" },
            },
          };
        }
        return {
          ok: true,
          data: {
            orders: [],
            shipments: [],
            pagination: { has_next_page: false },
          },
        };
      },
    });

    await withCfEnv(harness.env, async () => {
      const runId = await startShopSync(
        ctx.db,
        ctx.actor,
        party.id,
        "backfill",
      );
      // Launch Wake 1 (blocked in searchOrders) and Wake 2 (completes page 1 -> stepSeq=1)
      const wake1Promise = executeRunStepJob(ctx.db, {
        runId,
        purpose: "shop_sync",
      });
      // Wait a tick so wake1 reads stepSeq=0 and blocks on searchOrders
      await new Promise((resolve) => setTimeout(resolve, 25));
      const wake2Result = await executeRunStepJob(ctx.db, {
        runId,
        purpose: "shop_sync",
      });
      expect(wake2Result).toMatchObject({
        status: "waiting",
        detail: "shop_backfill_pace",
      });
      // Now advance page 2 -> completed (stepSeq=2)
      const page2Result = await executeRunStepJob(ctx.db, {
        runId,
        purpose: "shop_sync",
      });
      expect(page2Result).toEqual({
        status: "terminal",
        runStatus: "completed",
      });

      // Now release stale Wake 1 (which still holds stepSeq=0 snapshot!)
      releaseFirstSearch();
      const wake1Result = await wake1Promise;
      expect(wake1Result).toEqual({
        status: "skipped",
        detail: "checkpoint_advanced",
      });

      // Run stays completed at stepSeq=2, never rewound, and only Wake 2 scheduled a pending fetch!
      const [finalRow] = await db
        .select({ status: runTable.status, progress: runTable.progress })
        .from(runTable)
        .where(eq(runTable.id, runId));
      expect(finalRow?.status).toBe("completed");
      expect(finalRow?.progress).toMatchObject({ shopStepSeq: 2 });
      expect(harness.scheduled).toHaveLength(1);
    });
  });

  it("fences post-transaction pacing save via CAS so a newer step is never rewound or given a stale DO fetch", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const db = getDb(ctx.db);

    let runIdForHook: RunId | null = null;
    const harness = makeShopTestEnv({
      searchOrders: async () => ({
        ok: true,
        data: {
          orders: [
            syntheticOrder({
              id: "syn-pace-cas-1",
              placedAt: "2026-06-01T12:00:00Z",
              sellerName: "Synthetic Pace CAS Goods",
              sellerDomain: "pace-cas.example",
              shopifyShopId: "shop-pace-cas-1",
              shopifyOrderId: "ord-pace-cas-1",
            }),
          ],
          shipments: [],
          pagination: { has_next_page: true, cursor: "cur-2" },
        },
      }),
    });

    // Simulate a second wake advancing shopStepSeq from 1 -> 2 right after
    // page 1 commits (during post-tx thumbnail/pacing window) by intercepting
    // the Run row before saveShopWaitMetaCas via a fetch mock for the thumbnail.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.includes("cdn.shopify.com") && runIdForHook) {
        await db
          .update(runTable)
          .set({
            progress: sql`coalesce(${runTable.progress}, '{}'::jsonb) || jsonb_build_object('shopStepSeq', 2, 'shopCursor', jsonb_build_object('scope', ${shopSyncScope.enum.all}::text, 'cursor', 'cur-3'))`,
          })
          .where(eq(runTable.id, runIdForHook));
        return new Response("not found", { status: 404 });
      }
      return originalFetch(input, init);
    };

    try {
      await withCfEnv(harness.env, async () => {
        const runId = await startShopSync(
          ctx.db,
          ctx.actor,
          party.id,
          "backfill",
        );
        runIdForHook = runId;
        const result = await executeRunStepJob(ctx.db, {
          runId,
          purpose: "shop_sync",
        });
        expect(result).toEqual({
          status: "skipped",
          detail: "checkpoint_advanced",
        });
        // Post-transaction pacing save did NOT rewind cur-3 back to cur-2 and did NOT schedule stale DO fetch!
        const [row] = await db
          .select({ progress: runTable.progress })
          .from(runTable)
          .where(eq(runTable.id, runId));
        expect(row?.progress).toMatchObject({
          shopStepSeq: 2,
          shopCursor: { scope: "all", cursor: "cur-3" },
        });
        expect(harness.scheduled).toHaveLength(0);
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("isolates ambiguous similar seller refusals in a savepoint, retains ShopOrder evidence without overriding safeguards, and advances BOTH dated and all-history backfills", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const db = getDb(ctx.db);

    // Seed an existing similar vendor so "Synthetic Harbor Coffee Roasters"
    // trips resolveImportVendor's ambiguous similar-vendor CONSTRAINT_VIOLATION.
    await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Harbor Coffee",
    });

    const ambiguousOrder = syntheticOrder({
      id: "syn-ambig-1",
      placedAt: "2026-09-05T12:00:00Z",
      sellerName: "Synthetic Harbor Coffee Roasters",
      sellerDomain: "harbor-roasters.example",
      shopifyShopId: "shop-harbor-1",
      shopifyOrderId: "ord-harbor-1",
    });
    const cleanOrder = syntheticOrder({
      id: "syn-clean-2",
      placedAt: "2026-09-04T12:00:00Z",
      sellerName: "Synthetic Cedar Bakery",
      sellerDomain: "cedar-bakery.example",
      shopifyShopId: "shop-cedar-2",
      shopifyOrderId: "ord-cedar-2",
    });

    const harness = makeShopTestEnv({
      searchOrders: async () => ({
        ok: true,
        data: {
          orders: [ambiguousOrder, cleanOrder],
          shipments: [],
          pagination: { has_next_page: false },
        },
      }),
    });

    await withCfEnv(harness.env, async () => {
      // 1) Legacy dated backfill (explicit from/to, no scope)
      const datedRunId = await startShopSync(
        ctx.db,
        ctx.actor,
        party.id,
        "backfill",
        false,
        "2026-09-01",
      );
      // Narrow `to` to 2026-09-14 so one 14-day window completes the dated run.
      await db
        .update(runTable)
        .set({
          input: {
            kind: "shop_sync",
            mode: "backfill",
            from: "2026-09-01",
            to: "2026-09-14",
          },
        })
        .where(eq(runTable.id, datedRunId));

      const datedStep = await executeRunStepJob(ctx.db, {
        runId: datedRunId,
        purpose: "shop_sync",
      });
      expect(datedStep).toEqual({ status: "terminal", runStatus: "completed" });

      // Verify ambiguous seller was NOT auto-created as a duplicate Vendor and NOT booked as a Purchase.
      const vendorsAfterDated = await db
        .select({ name: vendor.name })
        .from(vendor);
      expect(
        vendorsAfterDated.some(
          (v) => v.name === "Synthetic Harbor Coffee Roasters",
        ),
      ).toBe(false);
      expect(
        vendorsAfterDated.some((v) => v.name === "Synthetic Cedar Bakery"),
      ).toBe(true);

      const ordersAfterDated = await db.select().from(shopOrder);
      const retainedAmbig = ordersAfterDated.find(
        (o) => o.shopOrderId === "syn-ambig-1",
      );
      const bookedClean = ordersAfterDated.find(
        (o) => o.shopOrderId === "syn-clean-2",
      );
      expect(retainedAmbig).toMatchObject({
        shopOrderId: "syn-ambig-1",
        sellerName: "Synthetic Harbor Coffee Roasters",
        vendorId: null,
        linkedPurchaseId: null,
      });
      expect(bookedClean?.vendorId).not.toBeNull();
      expect(bookedClean?.linkedPurchaseId).not.toBeNull();
      expect(await db.select().from(purchase)).toHaveLength(1);

      const [datedRunRow] = await db
        .select({ status: runTable.status, progress: runTable.progress })
        .from(runTable)
        .where(eq(runTable.id, datedRunId));
      expect(datedRunRow?.progress).toMatchObject({
        shopSummary: {
          pagesFetched: 1,
          nativeOrders: 2,
          unresolvedOrders: 1,
          oldestPlacedAt: "2026-09-04T12:00:00.000Z",
        },
      });

      // 2) Full-history scope=all backfill with a fresh ambiguous order + clean order
      const ambiguousAllOrder = syntheticOrder({
        id: "syn-ambig-all-3",
        placedAt: "2025-02-10T12:00:00Z",
        sellerName: "Synthetic Harbor Coffee Supply",
        sellerDomain: "harbor-supply.example",
        shopifyShopId: "shop-harbor-3",
        shopifyOrderId: "ord-harbor-3",
      });
      const cleanAllOrder = syntheticOrder({
        id: "syn-clean-all-4",
        placedAt: "2025-02-09T12:00:00Z",
        sellerName: "Synthetic Maple Hardware",
        sellerDomain: "maple-hardware.example",
        shopifyShopId: "shop-maple-4",
        shopifyOrderId: "ord-maple-4",
      });
      const allHarness = makeShopTestEnv({
        searchOrders: async () => ({
          ok: true,
          data: {
            orders: [ambiguousAllOrder, cleanAllOrder],
            shipments: [],
            pagination: { has_next_page: false },
          },
        }),
      });
      await withCfEnv(allHarness.env, async () => {
        const allRunId = await startShopSync(
          ctx.db,
          ctx.actor,
          party.id,
          "backfill",
        );
        const allStep = await executeRunStepJob(ctx.db, {
          runId: allRunId,
          purpose: "shop_sync",
        });
        expect(allStep).toEqual({ status: "terminal", runStatus: "completed" });

        const [retainedAllAmbig] = await db
          .select()
          .from(shopOrder)
          .where(eq(shopOrder.shopOrderId, "syn-ambig-all-3"));
        const [bookedAllClean] = await db
          .select()
          .from(shopOrder)
          .where(eq(shopOrder.shopOrderId, "syn-clean-all-4"));
        expect(retainedAllAmbig).toMatchObject({
          vendorId: null,
          linkedPurchaseId: null,
        });
        expect(bookedAllClean?.linkedPurchaseId).not.toBeNull();

        const [allRunRow] = await db
          .select({ progress: runTable.progress })
          .from(runTable)
          .where(eq(runTable.id, allRunId));
        expect(allRunRow?.progress).toMatchObject({
          shopSummary: {
            pagesFetched: 1,
            nativeOrders: 2,
            unresolvedOrders: 1,
            oldestPlacedAt: "2025-02-09T12:00:00.000Z",
          },
        });
      });
    });
  });

  it("pauses visibly on bad record payloads without advancing cursor, pauses on auth expiry, and recovers auth-paused + stranded runs", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const db = getDb(ctx.db);

    // 1) Malformed record payload -> paused with shop_record_error, cursor preserved
    const badRecordHarness = makeShopTestEnv({
      searchOrders: async () => ({
        ok: true,
        data: {
          orders: [{ id: "", source: "invalid_source_kind" }],
          shipments: [],
          pagination: { has_next_page: true, cursor: "should-not-advance" },
        },
      }),
    });
    await withCfEnv(badRecordHarness.env, async () => {
      const badRunId = await startShopSync(
        ctx.db,
        ctx.actor,
        party.id,
        "backfill",
      );
      const res = await executeRunStepJob(ctx.db, {
        runId: badRunId,
        purpose: "shop_sync",
      });
      expect(res).toEqual({ status: "paused", detail: "shop_record_error" });
      const [row] = await db
        .select({
          status: runTable.status,
          failureCode: runTable.failureCode,
          progress: runTable.progress,
        })
        .from(runTable)
        .where(eq(runTable.id, badRunId));
      expect(row?.status).toBe("paused");
      expect(row?.failureCode).toBe("shop_record_error");
      expect(
        (row?.progress as { shopCursor?: { cursor?: string } })?.shopCursor
          ?.cursor,
      ).toBeUndefined();
      // Retire this run before testing auth/stranded recovery
      await db
        .update(runTable)
        .set({ retiredAt: new Date() })
        .where(eq(runTable.id, badRunId));
    });

    // 2) Auth expiry -> paused_auth, then automatic recovery on reconnect + stranded queue recovery
    let connected = false;
    const authHarness = makeShopTestEnv({
      connected: () => connected,
      issue: () =>
        connected ? null : "Shop authorization expired. Connect again.",
      searchOrders: async () => {
        if (!connected) {
          throw new Error("Shop authorization expired. Connect again.");
        }
        return {
          ok: true,
          data: {
            orders: [],
            shipments: [],
            pagination: { has_next_page: false },
          },
        };
      },
    });
    await withCfEnv(authHarness.env, async () => {
      const runId = await startShopSync(
        ctx.db,
        ctx.actor,
        party.id,
        "backfill",
      );
      const paused = await executeRunStepJob(ctx.db, {
        runId,
        purpose: "shop_sync",
      });
      expect(paused).toEqual({
        status: "paused",
        detail: "shop_auth_required",
      });
      const [pausedRow] = await db
        .select({ status: runTable.status, failureCode: runTable.failureCode })
        .from(runTable)
        .where(eq(runTable.id, runId));
      expect(pausedRow).toEqual({
        status: "paused_auth",
        failureCode: "shop_auth_required",
      });

      // Reconnect -> resumeAuthPausedShopSyncs revives it and enqueues run_step
      connected = true;
      authHarness.queued.length = 0;
      expect(await resumeAuthPausedShopSyncs(ctx.db, party.id)).toBe(1);
      expect(authHarness.queued).toContainEqual(
        expect.objectContaining({
          kind: "run_step",
          runId,
          purpose: "shop_sync",
        }),
      );

      // Simulate stranded queue (heartbeat stale > 2m, no waitingUntil) -> runDirectShopDiscovery wakes it
      await db
        .update(runTable)
        .set({
          heartbeatAt: sql`now() - interval '10 minutes'`,
          updatedAt: sql`now() - interval '10 minutes'`,
        })
        .where(eq(runTable.id, runId));
      authHarness.queued.length = 0;
      expect(await recoverStrandedShopBackfills(ctx.db, party.id)).toBe(1);
      expect(authHarness.queued).toContainEqual(
        expect.objectContaining({
          kind: "run_step",
          runId,
          purpose: "shop_sync",
          reason: "backfill_recovery",
        }),
      );
      authHarness.queued.length = 0;
      await runDirectShopDiscovery(ctx.db);
      expect(authHarness.queued).toContainEqual(
        expect.objectContaining({
          kind: "run_step",
          runId,
          purpose: "shop_sync",
          reason: "backfill_recovery",
        }),
      );
    });
  });

  it("prevents joining mismatched backfill scopes or from dates and preserves active dated runs", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const db = getDb(ctx.db);
    const harness = makeShopTestEnv({
      searchOrders: async () => ({
        ok: true,
        data: {
          orders: [],
          shipments: [],
          pagination: { has_next_page: false },
        },
      }),
    });

    await withCfEnv(harness.env, async () => {
      const datedId = await startShopSync(
        ctx.db,
        ctx.actor,
        party.id,
        "backfill",
        false,
        "2026-01-01",
      );
      // Same explicit `from` joins the active dated run
      const sameDatedId = await startShopSync(
        ctx.db,
        ctx.actor,
        party.id,
        "backfill",
        false,
        "2026-01-01",
      );
      expect(sameDatedId).toBe(datedId);

      // Different explicit `from` does NOT join the existing dated run
      const otherDatedId = await startShopSync(
        ctx.db,
        ctx.actor,
        party.id,
        "backfill",
        false,
        "2025-06-01",
      );
      expect(otherDatedId).not.toBe(datedId);

      // Full-history (`from` omitted) does NOT join either dated run and preserves both
      const allId = await startShopSync(
        ctx.db,
        ctx.actor,
        party.id,
        "backfill",
      );
      expect(allId).not.toBe(datedId);
      expect(allId).not.toBe(otherDatedId);

      // Calling full-history again joins the active `scope: "all"` run
      const sameAllId = await startShopSync(
        ctx.db,
        ctx.actor,
        party.id,
        "backfill",
      );
      expect(sameAllId).toBe(allId);

      const [datedRow] = await db
        .select({ status: runTable.status, input: runTable.input })
        .from(runTable)
        .where(eq(runTable.id, datedId));
      expect(datedRow?.status).toBe("running");
      expect(datedRow?.input).toMatchObject({
        mode: "backfill",
        from: "2026-01-01",
      });
      expect(
        (datedRow?.input as Record<string, unknown>)?.scope,
      ).toBeUndefined();
    });
  });

  it("clears financialChecksum to null in retainUnresolvedShopOrder when a still-linked purchase has a changed payload", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const db = getDb(ctx.db);
    const runId = await startShopSync(ctx.db, ctx.actor, party.id, "backfill");

    const originalRaw = syntheticOrder({
      id: "syn-linked-checksum",
      placedAt: "2026-09-03T12:00:00Z",
      sellerName: "Synthetic Checksum Roasters",
      sellerDomain: "checksum-roasters.example",
      shopifyShopId: "shop-cs-1",
      shopifyOrderId: "ord-cs-1",
    });
    const originalMapped = await mapShopOrder(originalRaw);
    const booked = await intakeShopOrder(
      ctx.db,
      ctx.actor,
      party.id,
      runId,
      originalMapped,
    );
    expect(booked.purchaseId).not.toBeNull();

    // Unchanged payload retains the reconciled checksum.
    await retainUnresolvedShopOrder(
      ctx.db,
      ctx.actor,
      party.id,
      runId,
      originalMapped,
    );
    const [afterUnchanged] = await db
      .select({
        linkedPurchaseId: shopOrder.linkedPurchaseId,
        financialChecksum: shopOrder.financialChecksum,
      })
      .from(shopOrder)
      .where(eq(shopOrder.shopOrderId, "syn-linked-checksum"));
    expect(afterUnchanged).toEqual({
      linkedPurchaseId: booked.purchaseId,
      financialChecksum: originalMapped.row.financialChecksum,
    });

    // Changed total when booking rolled back must clear financialChecksum to null
    // so the next sync with the same changed payload does NOT skip booking.
    const changedRaw = {
      ...originalRaw,
      totals: [{ type: "total", amount: 9999 }],
    };
    const changedMapped = await mapShopOrder(changedRaw);
    expect(changedMapped.row.financialChecksum).not.toBe(
      originalMapped.row.financialChecksum,
    );
    await retainUnresolvedShopOrder(
      ctx.db,
      ctx.actor,
      party.id,
      runId,
      changedMapped,
    );
    const [afterChanged] = await db
      .select({
        linkedPurchaseId: shopOrder.linkedPurchaseId,
        financialChecksum: shopOrder.financialChecksum,
        total: shopOrder.total,
      })
      .from(shopOrder)
      .where(eq(shopOrder.shopOrderId, "syn-linked-checksum"));
    expect(afterChanged).toEqual({
      linkedPurchaseId: booked.purchaseId,
      financialChecksum: null,
      total: 9999n,
    });
  });

  it("seeds missing shopSummary on legacy in-flight dated backfills from prior receipts plus current window counts", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const db = getDb(ctx.db);
    const harness = makeShopTestEnv({
      searchOrders: async () => ({
        ok: true,
        data: {
          orders: [
            syntheticOrder({
              id: "syn-legacy-mid-1",
              placedAt: "2026-09-16T12:00:00Z",
              sellerName: "Synthetic Legacy Mill",
              sellerDomain: "legacy-mill.example",
              shopifyShopId: "shop-leg-1",
              shopifyOrderId: "ord-leg-1",
            }),
          ],
          shipments: [],
          pagination: { has_next_page: false },
        },
      }),
    });

    await withCfEnv(harness.env, async () => {
      const runId = await startShopSync(
        ctx.db,
        ctx.actor,
        party.id,
        "backfill",
        false,
        "2026-09-01",
      );
      await db
        .update(runTable)
        .set({
          input: {
            kind: "shop_sync",
            mode: "backfill",
            from: "2026-09-01",
            to: "2026-09-20",
          },
          progress: {
            attempt: 1,
            shopCursor: {
              from: "2026-09-15",
              to: "2026-09-20",
              cursor: "cur-win-2-p2",
              counts: {
                pagesFetched: 1,
                nativeOrders: 3,
                emailOrders: 1,
                standaloneShipments: 0,
                upstream429Count: 0,
                localDeferralCount: 0,
              },
            },
          },
        })
        .where(eq(runTable.id, runId));

      await db.insert(shopSyncWindowReceipt).values({
        runId,
        ledgerPartyId: party.id,
        mode: "backfill",
        windowFrom: new Date("2026-09-01T07:00:00.000Z"),
        windowTo: new Date("2026-09-15T07:00:00.000Z"),
        nativeOrders: 10,
        emailOrders: 2,
        standaloneShipments: 1,
        linkedPurchases: 10,
        pagesFetched: 2,
        upstream429Count: 1,
        localDeferralCount: 2,
      });

      const res = await executeRunStepJob(ctx.db, {
        runId,
        purpose: "shop_sync",
      });
      expect(res).toEqual({ status: "terminal", runStatus: "completed" });

      const [completed] = await db
        .select({ status: runTable.status, progress: runTable.progress })
        .from(runTable)
        .where(eq(runTable.id, runId));
      // 2 (prior receipt) + 1 (in-progress window) + 1 (this page) = 4 pages
      // 10 + 3 + 1 = 14 nativeOrders; 2 + 1 = 3 emailOrders; 1 shipment
      expect(completed?.progress).toMatchObject({
        shopSummary: {
          pagesFetched: 4,
          nativeOrders: 14,
          emailOrders: 3,
          standaloneShipments: 1,
          upstream429Count: 1,
          localDeferralCount: 2,
          oldestPlacedAt: "2026-09-16T12:00:00.000Z",
        },
      });
    });
  });
});
