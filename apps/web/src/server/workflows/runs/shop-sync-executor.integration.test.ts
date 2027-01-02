import { actorInRun } from "@cubby/schemas/context";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { LedgerPartyId, RunId } from "@cubby/schemas/identifiers";
import {
  shopBackfillSummarySchema,
  shopSyncScope,
} from "@cubby/schemas/run-fields";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import * as orderImport from "~/domains/purchase-import/server/operations/import-orders";
import { memberImportWorld } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import {
  purchaseForOrderAliases,
  retainOrderAliases,
} from "~/domains/purchase-money/server/repo/order-aliases";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import {
  intakeShopOrder,
  isRecoverableShopOrderRefusal,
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
import { shopShipmentCaptures } from "~/domains/shop/server/policy/shipments";
import { SHOP_HISTORY_ALLOWANCE_KEY } from "~/domains/shop/server/repo/history-allowance";
import { setCfEnv, withCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import { observabilitySnapshot } from "~/server/db/observability-schema";
import {
  purchase,
  entityExternalId,
  shipment,
  shipmentObservation,
  shipmentSourcePackage,
  run as runTable,
  shopOrder,
  shopSyncWindowReceipt,
  vendor,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { createAppError } from "~/server/errors/app-error";
import { ensureExternalSources } from "~/server/generic/entity-links/repo/entity-external-ids";
import type { ExternalAccountRpc } from "~/server/generic/external-account/rpc";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import { executeRunStepJob } from "./run-step-executor";

const ctx = withTestDb();
afterEach(() => {
  vi.restoreAllMocks();
  setCfEnv(undefined);
});

async function seedFreshShopSyncs(partyId: LedgerPartyId) {
  const now = new Date();
  for (const mode of ["tracking", "incremental"] as const) {
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "shop_sync",
      trigger: "scheduled",
      ledgerPartyId: partyId,
      execution: false,
      input: { kind: "shop_sync", mode, from: "2026-01-01", to: "2026-01-01" },
    });
    await getDb(ctx.db)
      .update(runTable)
      .set({ status: "completed", startedAt: now, endedAt: now })
      .where(eq(runTable.id, id));
  }
}

async function resetShopHistoryAllowance() {
  await getDb(ctx.db)
    .delete(observabilitySnapshot)
    .where(eq(observabilitySnapshot.key, SHOP_HISTORY_ALLOWANCE_KEY));
}

async function shopBackfillWorld() {
  const world = await memberImportWorld(ctx.db, ctx.actor);
  await seedFreshShopSyncs(world.party.id);
  return world;
}

async function expireShopWaitingUntil(
  db: ReturnType<typeof getDb>,
  runId: RunId,
) {
  await resetShopHistoryAllowance();
  await db
    .update(runTable)
    .set({
      progress: sql`coalesce(${runTable.progress}, '{}'::jsonb) || jsonb_build_object('waitingUntil', ${new Date(Date.now() - 5_000).toISOString()}::text)`,
    })
    .where(eq(runTable.id, runId));
}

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
    const { party } = await shopBackfillWorld();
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
      expect(harness.scheduled).toHaveLength(0);
      expect(harness.queued).toContainEqual(
        expect.objectContaining({
          kind: "run_step",
          runId,
          purpose: "shop_sync",
          reason: "shop_backfill_pace",
        }),
      );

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

  it("does not complete on a missing pagination cursor and pauses after bounded retries", async () => {
    const { party } = await shopBackfillWorld();
    const db = getDb(ctx.db);

    let searchCalls = 0;
    const harness = makeShopTestEnv({
      searchOrders: async () => {
        searchCalls += 1;
        return {
          ok: true,
          data: {
            orders: [],
            shipments: [],
            pagination: { has_next_page: true, cursor: null },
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
      for (let attempt = 1; attempt <= 3; attempt++) {
        const res = await executeRunStepJob(ctx.db, {
          runId,
          purpose: "shop_sync",
        });
        expect(res.status).toBe("waiting");
        // Early duplicate wake before waitingUntil must be skipped without
        // hitting Shop or burning retries.
        const callsBeforeEarly = searchCalls;
        const earlyWake = await executeRunStepJob(ctx.db, {
          runId,
          purpose: "shop_sync",
        });
        expect(earlyWake).toEqual({
          status: "skipped",
          detail: "awaiting_shop_retry",
        });
        expect(searchCalls).toBe(callsBeforeEarly);
        await expireShopWaitingUntil(db, runId);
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
    const { party } = await shopBackfillWorld();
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
              activity: [
                { at: "2026-12-26T18:00:00.000Z", pages: 25, records: 253 },
              ],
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

      // Re-runs from page 1 on the next household day -> fresh count is 1 page / 1 nativeOrder (no double-counting!)
      await resetShopHistoryAllowance();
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
      // Page history belongs to the Run, so both restarts keep it.
      const activityOf = (progress: unknown) =>
        shopBackfillSummarySchema.parse(
          (progress as Record<string, unknown>).shopSummary,
        ).activity;
      const activity = activityOf(paused?.progress);
      expect(activity?.map((bucket) => bucket.pages)).toEqual([25, 1]);
      expect(activityOf(resumed?.progress)).toEqual(activity);
      const resumedCursor = (resumed?.progress as Record<string, unknown>)
        ?.shopCursor as Record<string, unknown>;
      expect(resumedCursor.cursor).toBeUndefined();
      expect(resumedCursor.cursorExpired).toBeUndefined();
    });
  });

  it("prevents stale duplicate wakes from rewinding checkpoints via FOR UPDATE + CAS", async () => {
    const { party } = await shopBackfillWorld();
    const db = getDb(ctx.db);

    const firstSearchStarted = Promise.withResolvers<void>();
    const firstSearchBlocked = Promise.withResolvers<void>();
    let inFlight = 0;

    const harness = makeShopTestEnv({
      searchOrders: async (req): Promise<ShopRead<ShopOrders>> => {
        if (!req.pagination?.cursor) {
          inFlight += 1;
          if (inFlight === 1) {
            firstSearchStarted.resolve();
            await firstSearchBlocked.promise;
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
      await Promise.race([
        firstSearchStarted.promise,
        wake1Promise.then(() => {
          throw new Error("First wake finished before entering search");
        }),
      ]);
      try {
        // Immediate duplicate delivery while Wake 1 is in flight skips before hitting Shop.
        const duplicateInFlight = await executeRunStepJob(ctx.db, {
          runId,
          purpose: "shop_sync",
        });
        expect(duplicateInFlight).toEqual({
          status: "skipped",
          detail: "attempt_in_flight",
        });
        expect(inFlight).toBe(1);

        // Once the in-flight fence clears (e.g. next retry after expiry), Wake 2 completes page 1 -> stepSeq=1.
        await resetShopHistoryAllowance();
        const wake2Result = await executeRunStepJob(ctx.db, {
          runId,
          purpose: "shop_sync",
        });
        expect(wake2Result).toMatchObject({
          status: "waiting",
          detail: "shop_backfill_pace",
        });
        // Advance page 2 on the next day while Wake 1 still holds its page-1 snapshot.
        await resetShopHistoryAllowance();
        const page2Result = await executeRunStepJob(ctx.db, {
          runId,
          purpose: "shop_sync",
        });
        expect(page2Result).toEqual({
          status: "terminal",
          runStatus: "completed",
        });
      } finally {
        firstSearchBlocked.resolve();
      }
      const wake1Result = await wake1Promise;
      expect(wake1Result).toEqual({
        status: "skipped",
        detail: "checkpoint_advanced",
      });

      // Run stays completed at stepSeq=2, never rewound, and backfill never schedules an unguarded DO prefetch.
      const [finalRow] = await db
        .select({ status: runTable.status, progress: runTable.progress })
        .from(runTable)
        .where(eq(runTable.id, runId));
      expect(finalRow?.status).toBe("completed");
      expect(finalRow?.progress).toMatchObject({ shopStepSeq: 2 });
      expect(harness.scheduled).toHaveLength(0);
    });
  });

  it("fences post-transaction pacing save via CAS so a newer step is never rewound or given a stale DO fetch", async () => {
    const { party } = await shopBackfillWorld();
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
    const { party } = await shopBackfillWorld();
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
      expect(bookedClean).toMatchObject({
        vendorId: expect.any(String),
        linkedPurchaseId: expect.any(String),
      });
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
        expect(bookedAllClean).toMatchObject({
          linkedPurchaseId: expect.any(String),
        });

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

  it("books the rest of a page when one order's parcel fails its identity check", async () => {
    const { party } = await shopBackfillWorld();
    const db = getDb(ctx.db);
    const shipped = (id: string, trackingNumber: string) => ({
      ...syntheticOrder({
        id,
        placedAt: "2026-09-05T12:00:00Z",
        sellerName: `Synthetic seller ${id}`,
        sellerDomain: `${id}.example`,
        shopifyShopId: `shop-${id}`,
        shopifyOrderId: `ord-${id}`,
      }),
      fulfillment: {
        events: [
          {
            id: `event-${id}`,
            tracking_number: trackingNumber,
            type: "in_transit",
            occurred_at: "2026-09-06T14:00:00Z",
          },
        ],
      },
    });
    const harness = makeShopTestEnv({
      searchOrders: async () => ({
        ok: true,
        data: {
          orders: [
            shipped("conflict", "TRACK-CONFLICT"),
            shipped("clean", "TRACK-CLEAN"),
          ],
          shipments: [],
          pagination: { has_next_page: false },
        },
      }),
    });
    // Intake accepts this parcel; only the check before commit sees it undated.
    await db.execute(sql`
      CREATE FUNCTION undate_test_parcel() RETURNS trigger AS $$
      BEGIN
        IF NEW.event->>'trackingNumber' = 'TRACK-CONFLICT' THEN
          NEW.event := jsonb_set(NEW.event, '{time}', '{"kind":"unknown","value":null}');
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await db.execute(sql`
      CREATE TRIGGER undate_test_parcel BEFORE INSERT ON "ShipmentObservation"
      FOR EACH ROW EXECUTE FUNCTION undate_test_parcel()`);
    try {
      await withCfEnv(harness.env, async () => {
        const runId = await startShopSync(
          ctx.db,
          ctx.actor,
          party.id,
          "backfill",
        );
        expect(
          await executeRunStepJob(ctx.db, { runId, purpose: "shop_sync" }),
        ).toEqual({ status: "terminal", runStatus: "completed" });
        const [finished] = await db
          .select({ progress: runTable.progress })
          .from(runTable)
          .where(eq(runTable.id, runId));
        expect(finished?.progress).toMatchObject({
          shopSummary: {
            nativeOrders: 2,
            unresolvedOrders: 1,
            unresolvedSamples: [
              {
                sellerName: "Synthetic seller conflict",
                reason: expect.stringMatching(/within 60 days/u),
              },
            ],
          },
        });
      });
    } finally {
      await db.execute(
        sql`DROP TRIGGER undate_test_parcel ON "ShipmentObservation"`,
      );
      await db.execute(sql`DROP FUNCTION undate_test_parcel()`);
    }
    const linked = await db
      .select({
        id: shopOrder.shopOrderId,
        purchaseId: shopOrder.linkedPurchaseId,
      })
      .from(shopOrder);
    expect(linked).toHaveLength(2);
    expect(linked).toEqual(
      expect.arrayContaining([
        { id: "conflict", purchaseId: null },
        { id: "clean", purchaseId: expect.any(String) },
      ]),
    );
    expect(await db.select().from(purchase)).toHaveLength(1);
    expect(
      (await db.select().from(shipment)).map((row) => row.trackingNumber),
    ).toEqual(["TRACK-CLEAN"]);
  });

  it("books the rest of a page when one order's parcel was rejected", async () => {
    const { party } = await shopBackfillWorld();
    const db = getDb(ctx.db);
    let day = 6;
    const shipped = (id: string) => ({
      ...syntheticOrder({
        id,
        placedAt: "2026-09-05T12:00:00Z",
        sellerName: `Synthetic seller ${id}`,
        sellerDomain: `${id}.example`,
        shopifyShopId: `shop-${id}`,
        shopifyOrderId: `ord-${id}`,
      }),
      fulfillment: {
        events: [
          {
            id: `event-${id}-${day}`,
            tracking_number: `TRACK-${id}`,
            type: "in_transit",
            occurred_at: `2026-09-0${day}T14:00:00Z`,
          },
        ],
      },
    });
    let ids = ["rejected"];
    const harness = makeShopTestEnv({
      searchOrders: async () => ({
        ok: true,
        data: {
          orders: ids.map(shipped),
          shipments: [],
          pagination: { has_next_page: false },
        },
      }),
    });
    const sync = async () => {
      await resetShopHistoryAllowance();
      const runId = await startShopSync(
        ctx.db,
        ctx.actor,
        party.id,
        "backfill",
      );
      expect(
        await executeRunStepJob(ctx.db, { runId, purpose: "shop_sync" }),
      ).toEqual({ status: "terminal", runStatus: "completed" });
      const [finished] = await db
        .select({ progress: runTable.progress })
        .from(runTable)
        .where(eq(runTable.id, runId));
      return finished?.progress;
    };
    await withCfEnv(harness.env, async () => {
      await sync();
      const [parcel] = await db.select().from(shipment);
      await db.insert(decision).values({
        channel: "rejection",
        kind: "reject",
        subject: `shipment:${parcel!.id}`,
        slot: "",
        actorKind: "member",
        actorId: ctx.actor.userId,
      });
      day = 7;
      ids = ["rejected", "clean"];
      expect(await sync()).toMatchObject({
        shopSummary: {
          unresolvedOrders: 1,
          unresolvedSamples: [
            {
              sellerName: "Synthetic seller rejected",
              reason: expect.stringContaining("Shipment was rejected"),
            },
          ],
        },
      });
    });
    expect(
      (await db.select().from(shopOrder)).map((row) =>
        Boolean(row.linkedPurchaseId),
      ),
    ).toEqual([true, true]);

    // A held booking still tries the parcel, whose refusal must not be lost.
    await db.update(shopOrder).set({ financialChecksum: null });
    day = 8;
    ids = ["rejected"];
    const book = vi
      .spyOn(orderImport, "bookConnectedOrder")
      .mockImplementation(async (_db, _actor, _runId, order) => ({
        stableOrderId: order.stableOrderId,
        outcome: "conflict",
        purchaseId: null,
        findingCount: 1,
      }));
    try {
      await withCfEnv(harness.env, async () => {
        expect(await sync()).toMatchObject({
          shopSummary: {
            unresolvedOrders: 1,
            unresolvedSamples: [
              { reason: expect.stringContaining("Shipment was rejected") },
            ],
          },
        });
      });
      expect(book).toHaveBeenCalled();
    } finally {
      book.mockRestore();
    }
  });

  it("keeps the orders a page already committed and repeats it safely after a crash", async () => {
    const { party } = await shopBackfillWorld();
    const db = getDb(ctx.db);
    const shipped = (id: string) => ({
      ...syntheticOrder({
        id,
        placedAt: "2026-09-05T12:00:00Z",
        sellerName: `Synthetic seller ${id}`,
        sellerDomain: `${id}.example`,
        shopifyShopId: `shop-${id}`,
        shopifyOrderId: `ord-${id}`,
      }),
      fulfillment: {
        events: [
          {
            id: `event-${id}`,
            tracking_number: `TRACK-${id}`,
            type: "in_transit",
            occurred_at: "2026-09-06T14:00:00Z",
          },
        ],
      },
    });
    const harness = makeShopTestEnv({
      searchOrders: async () => ({
        ok: true,
        data: {
          orders: [shipped("first"), shipped("second")],
          shipments: [],
          pagination: { has_next_page: false },
        },
      }),
    });
    await db.execute(sql`
      CREATE FUNCTION crash_test_order() RETURNS trigger AS $$
      BEGIN
        IF NEW."shopOrderId" = 'second' THEN RAISE EXCEPTION 'synthetic crash'; END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await db.execute(sql`
      CREATE TRIGGER crash_test_order BEFORE INSERT ON "ShopOrder"
      FOR EACH ROW EXECUTE FUNCTION crash_test_order()`);
    await withCfEnv(harness.env, async () => {
      const runId = await startShopSync(
        ctx.db,
        ctx.actor,
        party.id,
        "backfill",
      );
      const step = () =>
        executeRunStepJob(ctx.db, { runId, purpose: "shop_sync" });
      try {
        expect(await step()).toEqual({
          status: "paused",
          detail: "shop_record_error",
        });
      } finally {
        await db.execute(sql`DROP TRIGGER crash_test_order ON "ShopOrder"`);
        await db.execute(sql`DROP FUNCTION crash_test_order()`);
      }
      const [first] = await db.select().from(purchase);
      expect(await db.select().from(purchase)).toHaveLength(1);
      expect(await db.select().from(shopSyncWindowReceipt)).toHaveLength(0);

      await db
        .update(runTable)
        .set({ status: "running", failureCode: null })
        .where(eq(runTable.id, runId));
      // Simulate the next household day so both concurrent wakes can enter commit.
      await resetShopHistoryAllowance();
      // Two wakes repeat the same page at once; only one may fetch and finish it.
      const outcomes = await Promise.all([step(), step()]);
      expect(outcomes).toContainEqual({
        status: "terminal",
        runStatus: "completed",
      });
      expect(outcomes).toContainEqual({
        status: "skipped",
        detail: expect.stringMatching(
          /^(attempt_in_flight|checkpoint_advanced)$/,
        ),
      });
      const bought = await db.select().from(purchase);
      expect(bought).toHaveLength(2);
      expect(bought.map(({ id }) => id)).toContain(first!.id);
      expect(await db.select().from(shipment)).toHaveLength(2);
      expect(await db.select().from(shipmentObservation)).toHaveLength(2);
      const [finished] = await db
        .select({ progress: runTable.progress })
        .from(runTable)
        .where(eq(runTable.id, runId));
      expect(finished?.progress).toMatchObject({
        shopSummary: { pagesFetched: 1, nativeOrders: 2, unresolvedOrders: 0 },
      });
    });
  });

  it("counts a booked order's refused parcel with its reason", async () => {
    const { party } = await shopBackfillWorld();
    const db = getDb(ctx.db);
    const scan = (id: string, trackingNumber: string, day: string) => ({
      id,
      tracking_number: trackingNumber,
      type: "in_transit",
      occurred_at: `${day}T14:00:00Z`,
    });
    const shipped = (id: string, events: ReturnType<typeof scan>[]) => ({
      ...syntheticOrder({
        id,
        placedAt: "2026-06-01T12:00:00Z",
        sellerName: `Synthetic seller ${id}`,
        sellerDomain: `${id}.example`,
        shopifyShopId: `shop-${id}`,
        shopifyOrderId: `ord-${id}`,
      }),
      fulfillment: { events },
    });
    const harness = makeShopTestEnv({
      searchOrders: async () => ({
        ok: true,
        data: {
          orders: [
            // One order cannot prove that its number came back as a second parcel.
            shipped("reused", [
              scan("early", "TRACK-reused", "2026-06-02"),
              scan("late", "TRACK-reused", "2026-09-06"),
            ]),
            shipped("clean", [scan("only", "TRACK-clean", "2026-06-02")]),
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
      );
      expect(
        await executeRunStepJob(ctx.db, { runId, purpose: "shop_sync" }),
      ).toEqual({ status: "terminal", runStatus: "completed" });
      const [finished] = await db
        .select({ progress: runTable.progress })
        .from(runTable)
        .where(eq(runTable.id, runId));
      expect(finished?.progress).toMatchObject({
        shopSummary: {
          unresolvedOrders: 1,
          unresolvedSamples: [
            {
              sellerName: "Synthetic seller reused",
              reason: expect.stringMatching(/\S/),
            },
          ],
        },
      });
    });
    expect(await db.select().from(purchase)).toHaveLength(2);
  });

  it.each([
    { name: "an older answer", retried: false, first: "delivered" },
    { name: "a retried answer", retried: true, first: "in_transit" },
  ])(
    "orders a stored order against $name by when Shop was asked",
    async ({ retried, first }) => {
      const { party } = await shopBackfillWorld();
      const db = getDb(ctx.db);
      const order = (id: string, delivery_status: string) => ({
        ...syntheticOrder({
          id,
          placedAt: "2026-09-05T12:00:00Z",
          sellerName: `Synthetic seller ${id}`,
          sellerDomain: `${id}.example`,
          shopifyShopId: `shop-${id}`,
          shopifyOrderId: `ord-${id}`,
        }),
        delivery_status,
      });
      const runId = await startShopSync(
        ctx.db,
        ctx.actor,
        party.id,
        "backfill",
      );
      let asked = 0;
      const harness = makeShopTestEnv({
        searchOrders: async () => {
          const answer = {
            ok: true as const,
            data: {
              orders: [
                order("first", "in_transit"),
                order("second", "in_transit"),
              ],
              shipments: [],
              pagination: { has_next_page: false },
            },
          };
          if (asked++) return answer;
          // While this request is in flight, a newer wake gets one order in.
          await new Promise((resolve) => setTimeout(resolve, 5));
          await intakeShopOrder(
            ctx.db,
            ctx.actor,
            party.id,
            runId,
            await mapShopOrder(order("first", "delivered")),
          );
          if (retried)
            throw Object.assign(new Error("reset"), { retryable: true });
          return answer;
        },
      });
      await withCfEnv(harness.env, async () => {
        expect(
          await executeRunStepJob(ctx.db, { runId, purpose: "shop_sync" }),
        ).toEqual({ status: "terminal", runStatus: "completed" });
      });
      const stored = await db
        .select({ id: shopOrder.shopOrderId, status: shopOrder.deliveryStatus })
        .from(shopOrder)
        .orderBy(shopOrder.shopOrderId);
      expect(stored).toEqual([
        { id: "first", status: first },
        { id: "second", status: "in_transit" },
      ]);
    },
  );

  it("isolates per-record parse failures (preserving usable raw evidence and surfacing unretainable IDs), pauses on auth expiry, and recovers auth-paused + stranded runs", async () => {
    const { party } = await shopBackfillWorld();
    const db = getDb(ctx.db);

    // 1) Mixed page: one record with a whitespace-only item title (fails
    // extractedPurchaseLine, falls back to source-only ShopOrder retention),
    // one unretainable record with invalid source (surfaced by raw ID), and
    // one valid sibling order (books normally) -> page advances without pausing.
    const whitespaceTitleOrder = {
      ...syntheticOrder({
        id: "syn-blank-title-1",
        placedAt: "2026-08-12T12:00:00Z",
        sellerName: "Synthetic Blank Line Shop",
        sellerDomain: "blank-line.example",
        shopifyShopId: "shop-blank-1",
        shopifyOrderId: "ord-blank-1",
      }),
      line_items: [
        {
          item: { id: "item-blank-1", price: 1500, title: "   " },
          quantity: { total: 1 },
          totals: [{ type: "total", amount: 1500 }],
        },
      ],
    };
    const validSiblingOrder = syntheticOrder({
      id: "syn-valid-sibling-1",
      placedAt: "2026-08-11T12:00:00Z",
      sellerName: "Synthetic Valid Sibling Goods",
      sellerDomain: "valid-sibling.example",
      shopifyShopId: "shop-valid-1",
      shopifyOrderId: "ord-valid-1",
    });
    const badRecordHarness = makeShopTestEnv({
      searchOrders: async () => ({
        ok: true,
        data: {
          orders: [
            whitespaceTitleOrder,
            {
              id: "syn-bad-source-1",
              source: "invalid_source_kind",
              seller: { name: "Synthetic Broken Source" },
            },
            validSiblingOrder,
          ],
          shipments: [],
          pagination: { has_next_page: true, cursor: "cur-after-bad-page" },
        },
      }),
    });
    await withCfEnv(badRecordHarness.env, async () => {
      const mixedRunId = await startShopSync(
        ctx.db,
        ctx.actor,
        party.id,
        "backfill",
      );
      const res = await executeRunStepJob(ctx.db, {
        runId: mixedRunId,
        purpose: "shop_sync",
      });
      expect(res).toMatchObject({
        status: "waiting",
        detail: "shop_backfill_pace",
      });
      const [retainedBlank] = await db
        .select()
        .from(shopOrder)
        .where(eq(shopOrder.shopOrderId, "syn-blank-title-1"));
      expect(retainedBlank).toMatchObject({
        shopOrderId: "syn-blank-title-1",
        sellerName: "Synthetic Blank Line Shop",
        vendorId: null,
        linkedPurchaseId: null,
        financialChecksum: null,
      });
      const [bookedSibling] = await db
        .select()
        .from(shopOrder)
        .where(eq(shopOrder.shopOrderId, "syn-valid-sibling-1"));
      expect(bookedSibling).toMatchObject({
        linkedPurchaseId: expect.any(String),
      });

      const [row] = await db
        .select({
          status: runTable.status,
          progress: runTable.progress,
        })
        .from(runTable)
        .where(eq(runTable.id, mixedRunId));
      expect(row?.status).toBe("running");
      expect(row?.progress).toMatchObject({
        shopCursor: { scope: "all", cursor: "cur-after-bad-page" },
        shopSummary: {
          pagesFetched: 1,
          nativeOrders: 2,
          unresolvedOrders: 2,
          oldestPlacedAt: "2026-08-11T12:00:00.000Z",
        },
      });
      const samples = (
        row?.progress as {
          shopSummary?: {
            unresolvedSamples?: Array<{
              shopOrder: string;
              sellerName: string | null;
            }>;
          };
        }
      )?.shopSummary?.unresolvedSamples;
      expect(samples).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            shopOrder: retainedBlank!.shortcode,
            sellerName: "Synthetic Blank Line Shop",
          }),
          expect.objectContaining({
            shopOrder: "syn-bad-source-1",
            sellerName: "Synthetic Broken Source",
          }),
        ]),
      );
      // Retire this run before testing auth/stranded recovery
      await db
        .update(runTable)
        .set({ retiredAt: new Date() })
        .where(eq(runTable.id, mixedRunId));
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
    const { party } = await shopBackfillWorld();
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
    const { party } = await shopBackfillWorld();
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
    const { party } = await shopBackfillWorld();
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

  it.each([false, true])(
    "isolates order-alias CONFLICT errors in savepoints and advances the page (unpriced: %s)",
    async (unpriced) => {
      const { party } = await shopBackfillWorld();
      const db = getDb(ctx.db);
      const seedVendor = await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic Alias Vendor",
      });

      // Purchase A & B own two different aliases for the same incoming order ->
      // purchaseForOrderAliases throws EXTERNAL_ID_CONFLICT ("multiple existing Purchases").
      const pA = await insertWithShortcode(ctx.db, "purchase", {
        vendorId: seedVendor.id,
        date: "2026-07-01",
      });
      const pB = await insertWithShortcode(ctx.db, "purchase", {
        vendorId: seedVendor.id,
        date: "2026-07-01",
      });
      await retainOrderAliases(ctx.db, pA.id, [
        {
          source: "shopify",
          kind: "platform_order_id",
          value: "ord-alias-multi-1",
        },
      ]);
      await retainOrderAliases(ctx.db, pB.id, [
        {
          source: "shopify",
          kind: "order_status_token",
          value: "tok-alias-multi-1",
        },
      ]);

      // Purchase C owns the order token. The Shop order's existing link to
      // Purchase D and matching legacy checksum do not prove a booking.
      const pC = await insertWithShortcode(ctx.db, "purchase", {
        vendorId: seedVendor.id,
        purchaserOverrideId: party.id,
        date: "2026-07-02",
      });
      const pD = await insertWithShortcode(ctx.db, "purchase", {
        vendorId: seedVendor.id,
        purchaserOverrideId: party.id,
        date: "2026-07-02",
      });
      await retainOrderAliases(ctx.db, pC.id, [
        {
          source: "shopify",
          kind: "order_status_token",
          value: "tok-alias-held-2",
        },
      ]);

      const heldOrder = {
        ...syntheticOrder({
          id: "syn-alias-held-2",
          placedAt: "2026-07-02T12:00:00Z",
          sellerName: "Synthetic Alias Vendor",
          sellerDomain: "alias-vendor.example",
          shopifyShopId: "shop-alias-2",
          shopifyOrderId: "ord-alias-held-2",
        }),
        ...(unpriced ? { totals: [] } : {}),
        permalink_url: "https://alias-vendor.example/orders/tok-alias-held-2",
        fulfillment: {
          events: [
            {
              id: "ev-held-existing",
              tracking_number: "TRACK-HELD-EXISTING-2",
              type: "delivered",
              occurred_at: "2026-07-02T13:00:00Z",
            },
            {
              id: "ev-held-detached",
              tracking_number: "TRACK-HELD-DETACHED-2",
              type: "delivered",
              occurred_at: "2026-07-02T13:30:00Z",
            },
            {
              id: "ev-held-fresh",
              tracking_number: "TRACK-HELD-FRESH-2",
              type: "in_transit",
              occurred_at: "2026-07-02T14:00:00Z",
            },
          ],
        },
      };
      const heldMapped = await mapShopOrder(heldOrder);
      const priorHeldOrder = {
        ...heldOrder,
        fulfillment: {
          events: [
            {
              ...heldOrder.fulfillment.events[0]!,
              id: "ev-held-prior",
              type: "in_transit",
            },
          ],
        },
      };
      const heldShopOrder = await insertWithShortcode(ctx.db, "shopOrder", {
        ledgerPartyId: party.id,
        source: "shopify",
        shopOrderId: "syn-alias-held-2",
        displayName: "Held Replay Order",
        sellerName: "Synthetic Alias Vendor",
        sellerDomain: "alias-vendor.example",
        shopifyShopId: "shop-alias-2",
        shopifyOrderId: "ord-alias-held-2",
        vendorId: seedVendor.id,
        linkedPurchaseId: pD.id,
        financialChecksum: heldMapped.row.financialChecksum,
        rawPayload: priorHeldOrder,
        lastSyncedAt: new Date(),
      });

      const detachedParcel = await insertWithShortcode(ctx.db, "shipment", {
        name: "Detached parcel",
        purpose: "incoming",
      });
      await db.insert(shipmentSourcePackage).values({
        shipmentId: detachedParcel.id,
        sourceKey: `shop_order:${heldShopOrder.shortcode}`,
        packageKey: "TRACK-HELD-DETACHED-2",
      });

      const multiOrder = {
        ...syntheticOrder({
          id: "syn-alias-multi-1",
          placedAt: "2026-07-01T12:00:00Z",
          sellerName: "Synthetic Alias Vendor",
          sellerDomain: "alias-vendor.example",
          shopifyShopId: "shop-alias-1",
          shopifyOrderId: "ord-alias-multi-1",
        }),
        permalink_url: "https://alias-vendor.example/orders/tok-alias-multi-1",
      };
      const cleanOrder = syntheticOrder({
        id: "syn-alias-clean-3",
        placedAt: "2026-07-03T12:00:00Z",
        sellerName: "Synthetic Clean Alias Goods",
        sellerDomain: "clean-alias.example",
        shopifyShopId: "shop-alias-3",
        shopifyOrderId: "ord-alias-clean-3",
      });

      const harness = makeShopTestEnv({
        searchOrders: async () => ({
          ok: true,
          data: {
            orders: [multiOrder, heldOrder, cleanOrder],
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
        );
        const [existingCapture] = shopShipmentCaptures(
          priorHeldOrder,
          heldShopOrder.lastSyncedAt,
          parseShortcodeFor("shopOrder", heldShopOrder.shortcode),
        );
        await recordShipmentEvidence(
          ctx.db,
          {
            ...existingCapture!,
            purchaseId: parseShortcodeFor("purchase", pD.shortcode),
          },
          actorInRun(ctx.actor, runId),
        );
        const [existingParcel] = await db
          .select()
          .from(shipment)
          .where(eq(shipment.trackingNumber, "TRACK-HELD-EXISTING-2"));
        const step = await executeRunStepJob(ctx.db, {
          runId,
          purpose: "shop_sync",
        });
        expect(step).toEqual({ status: "terminal", runStatus: "completed" });

        const [retainedMulti] = await db
          .select()
          .from(shopOrder)
          .where(eq(shopOrder.shopOrderId, "syn-alias-multi-1"));
        const [retainedHeld] = await db
          .select()
          .from(shopOrder)
          .where(eq(shopOrder.shopOrderId, "syn-alias-held-2"));
        const [bookedClean] = await db
          .select()
          .from(shopOrder)
          .where(eq(shopOrder.shopOrderId, "syn-alias-clean-3"));

        expect(retainedMulti?.linkedPurchaseId).toBeNull();
        expect(retainedHeld?.linkedPurchaseId).toBe(pD.id);
        expect(retainedHeld?.financialChecksum).toBeNull();
        expect(retainedHeld?.rawPayload).toMatchObject({
          id: heldOrder.id,
          fulfillment: heldOrder.fulfillment,
        });
        expect(
          await db
            .select()
            .from(shipment)
            .where(eq(shipment.trackingNumber, "TRACK-HELD-FRESH-2")),
        ).toEqual([]);
        expect(
          await db
            .select()
            .from(shipmentObservation)
            .where(eq(shipmentObservation.shipmentId, existingParcel!.id)),
        ).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              event: expect.objectContaining({ kind: "delivered" }),
            }),
          ]),
        );
        expect(
          await purchaseForOrderAliases(ctx.db, [
            {
              source: "shopify",
              kind: "order_status_token",
              value: "tok-alias-held-2",
            },
          ]),
        ).toBe(pC.id);
        expect(
          await db
            .select()
            .from(shipmentObservation)
            .where(eq(shipmentObservation.shipmentId, detachedParcel.id)),
        ).toEqual([]);
        expect(
          await purchaseForOrderAliases(ctx.db, [
            {
              source: "shopify",
              kind: "platform_order_id",
              value: "ord-alias-held-2",
            },
          ]),
        ).toBeNull();
        expect(bookedClean).toMatchObject({
          linkedPurchaseId: expect.any(String),
        });

        const [completed] = await db
          .select({ progress: runTable.progress })
          .from(runTable)
          .where(eq(runTable.id, runId));
        expect(completed?.progress).toMatchObject({
          shopSummary: {
            pagesFetched: 1,
            nativeOrders: 3,
            unresolvedOrders: 2,
          },
        });
      });
    },
  );

  it("holds an unlinked token before matching a different Purchase's parcel", async () => {
    const { party } = await shopBackfillWorld();
    const db = getDb(ctx.db);
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Token Seller",
    });
    const owner = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: seller.id,
      date: "2026-07-01",
    });
    const other = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: seller.id,
      date: "2026-07-01",
    });
    await retainOrderAliases(ctx.db, owner.id, [
      {
        source: "shopify",
        kind: "order_status_token",
        value: "token-unlinked-conflict",
      },
    ]);
    const raw = {
      ...syntheticOrder({
        id: "unlinked-conflict",
        placedAt: "2026-07-01T12:00:00Z",
        sellerName: seller.name,
        sellerDomain: "token.example",
        shopifyShopId: "token-shop",
        shopifyOrderId: "unlinked-platform",
      }),
      totals: [],
      permalink_url: "https://token.example/orders/token-unlinked-conflict",
      fulfillment: {
        events: [
          {
            id: "unlinked-old",
            tracking_number: "TRACK-UNLINKED-OLD",
            type: "delivered",
            occurred_at: "2026-07-02T13:00:00Z",
          },
          {
            id: "unlinked-new",
            tracking_number: "TRACK-UNLINKED-NEW",
            type: "in_transit",
            occurred_at: "2026-07-02T14:00:00Z",
          },
        ],
      },
    };
    const runId = await startShopSync(ctx.db, ctx.actor, party.id, "backfill");
    const priorRaw = { ...raw, id: "other-source-order" };
    const priorOrder = await insertWithShortcode(ctx.db, "shopOrder", {
      ledgerPartyId: party.id,
      source: "shopify",
      shopOrderId: priorRaw.id,
      displayName: "Other",
      linkedPurchaseId: other.id,
      rawPayload: priorRaw,
      lastSyncedAt: new Date(),
    });
    const [priorCapture] = shopShipmentCaptures(
      priorRaw,
      priorOrder.lastSyncedAt,
      parseShortcodeFor("shopOrder", priorOrder.shortcode),
    );
    await recordShipmentEvidence(
      ctx.db,
      {
        ...priorCapture!,
        purchaseId: parseShortcodeFor("purchase", other.shortcode),
      },
      actorInRun(ctx.actor, runId),
    );
    const [parcel] = await db
      .select()
      .from(shipment)
      .where(eq(shipment.trackingNumber, "TRACK-UNLINKED-OLD"));
    const before = await db
      .select()
      .from(shipmentObservation)
      .where(eq(shipmentObservation.shipmentId, parcel!.id));
    await retainUnresolvedShopOrder(
      ctx.db,
      ctx.actor,
      party.id,
      runId,
      await mapShopOrder(raw),
    );
    const [saved] = await db
      .select()
      .from(shopOrder)
      .where(eq(shopOrder.shopOrderId, raw.id));
    expect(saved?.linkedPurchaseId).toBeNull();
    expect(saved?.rawPayload).toMatchObject({ fulfillment: raw.fulfillment });
    expect(
      await db
        .select()
        .from(shipmentObservation)
        .where(eq(shipmentObservation.shipmentId, parcel!.id)),
    ).toEqual(before);
    expect(
      await db
        .select()
        .from(shipment)
        .where(eq(shipment.trackingNumber, "TRACK-UNLINKED-NEW")),
    ).toEqual([]);
    expect(
      await purchaseForOrderAliases(ctx.db, [
        {
          source: "shopify",
          kind: "platform_order_id",
          value: "unlinked-platform",
        },
      ]),
    ).toBeNull();
  });

  it("holds shipment associations when seller identifiers belong to different vendors", async () => {
    const { party } = await shopBackfillWorld();
    const db = getDb(ctx.db);
    const sellerA = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Seller A",
    });
    const sellerB = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Seller B",
    });
    const prior = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: sellerA.id,
      date: "2026-07-01",
    });
    await ensureExternalSources(ctx.db, ["shopify"]);
    await db.insert(entityExternalId).values([
      {
        entityId: sellerA.id,
        entityKind: "vendor",
        source: "shopify",
        kind: "shopify_shop_id",
        externalId: "seller-conflict",
      },
      {
        entityId: sellerB.id,
        entityKind: "vendor",
        source: "shopify",
        kind: "shopify_domain",
        externalId: "seller-conflict.myshopify.com",
      },
    ]);
    const raw = {
      ...syntheticOrder({
        id: "seller-conflict-order",
        placedAt: "2026-07-01T12:00:00Z",
        sellerName: sellerA.name,
        sellerDomain: "seller-conflict.example",
        shopifyShopId: "seller-conflict",
        shopifyOrderId: "seller-conflict-platform",
      }),
      fulfillment: {
        events: [
          {
            id: "seller-conflict-event",
            tracking_number: "TRACK-SELLER-CONFLICT",
            type: "in_transit",
            occurred_at: "2026-07-02T14:00:00Z",
          },
        ],
      },
    };
    await insertWithShortcode(ctx.db, "shopOrder", {
      ledgerPartyId: party.id,
      source: "shopify",
      shopOrderId: raw.id,
      displayName: "Synthetic",
      vendorId: sellerA.id,
      linkedPurchaseId: prior.id,
      rawPayload: raw,
      lastSyncedAt: new Date(),
    });
    const runId = await startShopSync(ctx.db, ctx.actor, party.id, "backfill");
    await retainUnresolvedShopOrder(
      ctx.db,
      ctx.actor,
      party.id,
      runId,
      await mapShopOrder(raw),
    );
    const [saved] = await db
      .select()
      .from(shopOrder)
      .where(eq(shopOrder.shopOrderId, raw.id));
    expect(saved?.linkedPurchaseId).toBe(prior.id);
    expect(saved?.rawPayload).toMatchObject({ fulfillment: raw.fulfillment });
    expect(
      await db
        .select()
        .from(shipment)
        .where(eq(shipment.trackingNumber, "TRACK-SELLER-CONFLICT")),
    ).toEqual([]);
    expect(
      await purchaseForOrderAliases(ctx.db, [
        {
          source: "shopify",
          kind: "platform_order_id",
          value: "seller-conflict-platform",
        },
      ]),
    ).toBeNull();
  });

  it("keeps the exact cursor on generic upstream rejections without resetting or fabricating dates, and allows later cursor-expiry recoveries after passing prior depth", async () => {
    const { party } = await shopBackfillWorld();
    const db = getDb(ctx.db);

    // Part 1: Generic upstream rejection keeps exact cursor across retries, pauses
    // without cursorExpired, and resumes from the same cursor.
    let rejectUpstream = true;
    const genericHarness = makeShopTestEnv({
      searchOrders: async () => {
        if (rejectUpstream) {
          return {
            ok: false,
            code: "upstream_response_rejected",
            detail: "Shop temporarily refused this request",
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
    await withCfEnv(genericHarness.env, async () => {
      const runId = await startShopSync(
        ctx.db,
        ctx.actor,
        party.id,
        "backfill",
      );
      await db
        .update(runTable)
        .set({
          progress: {
            attempt: 1,
            shopStepSeq: 5,
            shopCursor: {
              scope: "all",
              cursor: "cur-exact-5",
              counts: {
                pagesFetched: 5,
                nativeOrders: 50,
                emailOrders: 0,
                standaloneShipments: 0,
                upstream429Count: 0,
                localDeferralCount: 0,
              },
            },
            shopSummary: {
              pagesFetched: 5,
              nativeOrders: 50,
              emailOrders: 0,
              standaloneShipments: 0,
              upstream429Count: 0,
              localDeferralCount: 0,
              unresolvedOrders: 0,
              oldestPlacedAt: "2024-05-01T12:00:00.000Z",
              lastPageAt: "2026-12-26T18:00:00.000Z",
            },
          },
        })
        .where(eq(runTable.id, runId));

      for (let attempt = 1; attempt <= 3; attempt++) {
        const waitRes = await executeRunStepJob(ctx.db, {
          runId,
          purpose: "shop_sync",
        });
        expect(waitRes.status).toBe("waiting");
        await expireShopWaitingUntil(db, runId);
      }
      const pausedRes = await executeRunStepJob(ctx.db, {
        runId,
        purpose: "shop_sync",
      });
      expect(pausedRes).toEqual({
        status: "paused",
        detail: "shop_upstream_rejected",
      });

      const [pausedRow] = await db
        .select({
          status: runTable.status,
          failureCode: runTable.failureCode,
          progress: runTable.progress,
        })
        .from(runTable)
        .where(eq(runTable.id, runId));
      expect(pausedRow).toMatchObject({
        status: "paused",
        failureCode: "shop_upstream_rejected",
        progress: {
          shopCursor: { scope: "all", cursor: "cur-exact-5" },
        },
      });
      const pausedCursor = (
        pausedRow?.progress as { shopCursor?: Record<string, unknown> }
      )?.shopCursor;
      expect(pausedCursor?.cursorExpired).toBeUndefined();
      expect(pausedCursor?.from).toBeUndefined();
      expect(pausedCursor?.to).toBeUndefined();

      // Resume retries the exact same cursor on the next day and completes.
      await resetShopHistoryAllowance();
      rejectUpstream = false;
      genericHarness.searchRequests.length = 0;
      await startShopSync(ctx.db, ctx.actor, party.id, "backfill");
      const resumedStep = await executeRunStepJob(ctx.db, {
        runId,
        purpose: "shop_sync",
      });
      expect(resumedStep).toEqual({
        status: "terminal",
        runStatus: "completed",
      });
      expect(genericHarness.searchRequests[0]).toEqual({
        filters: { status: "all" },
        pagination: { limit: 10, cursor: "cur-exact-5" },
      });
    });

    // Part 2: Expired cursor recovery clears cursorResets once traversal gets
    // deeper than the prior expiry depth, allowing a second recovery later.
    let expiredSecondTime = false;
    const deeperHarness = makeShopTestEnv({
      searchOrders: async (req): Promise<ShopRead<ShopOrders>> => {
        const cur = req.pagination?.cursor;
        if (cur === "cur-first-expire") {
          return {
            ok: false,
            code: "upstream_response_rejected",
            detail: "Pagination cursor expired",
          };
        }
        if (!cur) {
          return {
            ok: true,
            data: {
              orders: [],
              shipments: [],
              pagination: { has_next_page: true, cursor: "cur-p2" },
            },
          };
        }
        if (cur === "cur-p2") {
          return {
            ok: true,
            data: {
              orders: [],
              shipments: [],
              pagination: { has_next_page: true, cursor: "cur-p3" },
            },
          };
        }
        if (cur === "cur-p3" && !expiredSecondTime) {
          expiredSecondTime = true;
          return {
            ok: true,
            data: {
              orders: [],
              shipments: [],
              pagination: { has_next_page: true, cursor: "cur-second-expire" },
            },
          };
        }
        if (cur === "cur-second-expire") {
          return {
            ok: false,
            code: "upstream_response_rejected",
            detail: "Pagination cursor expired",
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
    await withCfEnv(deeperHarness.env, async () => {
      const runId = await startShopSync(
        ctx.db,
        ctx.actor,
        party.id,
        "backfill",
      );
      await db
        .update(runTable)
        .set({
          progress: {
            attempt: 1,
            shopStepSeq: 2,
            shopCursor: {
              scope: "all",
              cursor: "cur-first-expire",
              counts: {
                pagesFetched: 2,
                nativeOrders: 0,
                emailOrders: 0,
                standaloneShipments: 0,
                upstream429Count: 0,
                localDeferralCount: 0,
              },
            },
          },
        })
        .where(eq(runTable.id, runId));

      // First expiry at depth 2 -> auto resets with lastCursorResetPages = 2
      expect(
        await executeRunStepJob(ctx.db, { runId, purpose: "shop_sync" }),
      ).toMatchObject({ status: "waiting", detail: "shop_cursor_reset" });
      // Progress through pages 1, 2, 3 across household days (pagesFetched=3 > 2 clears cursorResets)
      for (let i = 0; i < 3; i++) {
        await resetShopHistoryAllowance();
        expect(
          await executeRunStepJob(ctx.db, { runId, purpose: "shop_sync" }),
        ).toMatchObject({ status: "waiting", detail: "shop_backfill_pace" });
      }
      // Second expiry deeper at page 3 -> automatically resets again instead of pausing!
      await resetShopHistoryAllowance();
      expect(
        await executeRunStepJob(ctx.db, { runId, purpose: "shop_sync" }),
      ).toMatchObject({ status: "waiting", detail: "shop_cursor_reset" });
    });
  });

  it("auto-resumes transient shop_sync_error pauses across all modes during scheduled sweep without creating duplicate concurrent runs", async () => {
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
      const allId = await startShopSync(
        ctx.db,
        ctx.actor,
        party.id,
        "backfill",
      );
      const datedId = await startShopSync(
        ctx.db,
        ctx.actor,
        party.id,
        "backfill",
        false,
        "2026-01-01",
      );
      const incId = await startShopSync(
        ctx.db,
        ctx.actor,
        party.id,
        "incremental",
      );
      const trackId = await startShopSync(
        ctx.db,
        ctx.actor,
        party.id,
        "tracking",
      );
      const nonTransientId = await startShopSync(
        ctx.db,
        ctx.actor,
        party.id,
        "backfill",
        false,
        "2025-01-01",
      );

      for (const id of [allId, datedId, incId, trackId]) {
        await db
          .update(runTable)
          .set({
            status: "paused",
            failureCode: "shop_sync_error",
            dispatchError: "Transient upstream timeout",
          })
          .where(eq(runTable.id, id));
      }
      await db
        .update(runTable)
        .set({
          status: "paused",
          failureCode: "shop_upstream_rejected",
          dispatchError: "Persistent refusal",
        })
        .where(eq(runTable.id, nonTransientId));

      harness.queued.length = 0;
      await runDirectShopDiscovery(ctx.db);

      const runs = await db
        .select({
          id: runTable.id,
          status: runTable.status,
          failureCode: runTable.failureCode,
        })
        .from(runTable)
        .where(eq(runTable.purpose, "shop_sync"));
      // No duplicate incremental or tracking Runs created beside the resumed ones.
      expect(runs).toHaveLength(5);

      const byId = new Map(runs.map((r) => [r.id, r]));
      for (const id of [allId, datedId, incId, trackId]) {
        expect(byId.get(id)).toMatchObject({
          status: "running",
          failureCode: null,
        });
        expect(harness.queued).toContainEqual(
          expect.objectContaining({
            kind: "run_step",
            runId: id,
            purpose: "shop_sync",
          }),
        );
      }
      // Non-transient refusal remains visibly paused for manual attention.
      expect(byId.get(nonTransientId)).toMatchObject({
        status: "paused",
        failureCode: "shop_upstream_rejected",
      });
    });
  });

  it("rethrows post-commit errors when CAS misses so the queue retries instead of stranding the Run", async () => {
    const { party } = await shopBackfillWorld();
    const db = getDb(ctx.db);
    let pageNum = 0;
    const harness = makeShopTestEnv({
      searchOrders: async () => ({
        ok: true,
        data: {
          orders: [],
          shipments: [],
          pagination: {
            has_next_page: true,
            cursor: `cur-after-commit-${++pageNum}`,
          },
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

      // 1) Transient commit-ack error AFTER Postgres committed shopStepSeq 0 -> 1
      const origTx = db.transaction.bind(db);
      let txCount = 0;
      vi.spyOn(db, "transaction").mockImplementation(async (cb, cfg) => {
        txCount += 1;
        const result = await origTx(cb, cfg);
        // tx #1 is claimShopHistoryPageAttempt; tx #2 is commitShopSyncPage.
        if (txCount === 2) {
          throw new Error("connection terminated unexpectedly");
        }
        return result;
      });
      await expect(
        executeRunStepJob(ctx.db, { runId, purpose: "shop_sync" }),
      ).rejects.toThrow("connection terminated unexpectedly");
      vi.restoreAllMocks();

      const [afterTransient] = await db
        .select({ status: runTable.status, progress: runTable.progress })
        .from(runTable)
        .where(eq(runTable.id, runId));
      expect(afterTransient?.status).toBe("running");
      expect(afterTransient?.progress).toMatchObject({
        shopStepSeq: 1,
        shopCursor: { scope: "all", cursor: "cur-after-commit-1" },
      });

      // 2) Non-transient post-commit error AFTER Postgres committed shopStepSeq 1 -> 2
      txCount = 0;
      vi.spyOn(db, "transaction").mockImplementation(async (cb, cfg) => {
        txCount += 1;
        const result = await origTx(cb, cfg);
        if (txCount === 2) {
          throw new Error("post-commit effect failure");
        }
        return result;
      });
      await expect(
        executeRunStepJob(ctx.db, { runId, purpose: "shop_sync" }),
      ).rejects.toThrow("post-commit effect failure");
      vi.restoreAllMocks();

      const [afterNonTransient] = await db
        .select({ status: runTable.status, progress: runTable.progress })
        .from(runTable)
        .where(eq(runTable.id, runId));
      expect(afterNonTransient?.status).toBe("running");
      expect(afterNonTransient?.progress).toMatchObject({ shopStepSeq: 2 });
    });
  });

  it("handles blank/overlong shipment fields, NUL bytes, and remaining ZodErrors across normal, fallback, and valid sibling orders without pausing or rolling back siblings", async () => {
    const { party } = await shopBackfillWorld();
    const db = getDb(ctx.db);

    // Direct refusal classification checks: ZodError in cause chain is
    // recoverable, while ownership/liveness and 5xx AppErrors are never swallowed.
    const zodFailure = z.string().min(1).safeParse("").error!;
    expect(isRecoverableShopOrderRefusal(zodFailure)).toBe(true);
    expect(
      isRecoverableShopOrderRefusal(
        new Error("shipment validation failed", { cause: zodFailure }),
      ),
    ).toBe(true);
    expect(
      isRecoverableShopOrderRefusal(
        createAppError("INVALID_INPUT", "bad shipment payload", zodFailure),
      ),
    ).toBe(true);
    expect(
      isRecoverableShopOrderRefusal(
        createAppError("AI_SUGGESTION_UNUSABLE", "internal error", zodFailure),
      ),
    ).toBe(false);
    expect(
      isRecoverableShopOrderRefusal(
        createAppError(
          "CONSTRAINT_VIOLATION",
          "This Shop sync Run does not own the order or is no longer running.",
        ),
      ),
    ).toBe(false);
    expect(
      isRecoverableShopOrderRefusal(
        new Error(
          "This Shop sync Run does not own the order or is no longer running.",
          { cause: zodFailure },
        ),
      ),
    ).toBe(false);

    // 1) Normal order with blank location "", overlong location (>500), blank
    // parent carrier "", overlong description (>4000), and NUL bytes -> normalizes
    // cleanly, books Purchase, and records shipment evidence.
    const normalizedNormalOrder = {
      ...syntheticOrder({
        id: "syn-ship-norm-1",
        placedAt: "2026-08-20T12:00:00Z",
        sellerName: "Synthetic Ship\0Norm Co",
        sellerDomain: "ship-norm.example",
        shopifyShopId: "shop-ship-norm-1",
        shopifyOrderId: "ord-ship-norm-1",
      }),
      tracking_number: "TRACK-NORM-1",
      carrier: "",
      fulfillment: {
        events: [
          {
            id: "ev-norm-blank-loc",
            tracking_number: "TRACK-NORM-1",
            type: "in_transit",
            occurred_at: "2026-08-20T14:00:00Z",
            location: "",
            description: `${"D".repeat(4500)}\0tail`,
          },
          {
            id: "ev-norm-overlong-loc",
            tracking_number: "TRACK-NORM-2",
            type: "in_transit",
            occurred_at: "2026-08-20T15:00:00Z",
            location: `${"L".repeat(600)}\0loc`,
            description: "In transit\0update",
          },
        ],
      },
    };

    // 2) Parse fallback order (whitespace-only title) with blank location ""
    // and NUL bytes -> retained via retainUnresolvedShopOrder without crashing.
    const fallbackBlankLocOrder = {
      ...syntheticOrder({
        id: "syn-ship-fallback-2",
        placedAt: "2026-08-19T12:00:00Z",
        sellerName: "Synthetic Fallback\0Ship",
        sellerDomain: "fallback-ship.example",
        shopifyShopId: "shop-ship-fb-2",
        shopifyOrderId: "ord-ship-fb-2",
      }),
      tracking_number: "TRACK-FB-2",
      carrier: "",
      line_items: [
        {
          item: { id: "item-fb-blank", price: 1500, title: "   " },
          quantity: { total: 1 },
          totals: [{ type: "total", amount: 1500 }],
        },
      ],
      fulfillment: {
        events: [
          {
            id: "ev-fb-blank-loc",
            tracking_number: "TRACK-FB-2",
            type: "in_transit",
            occurred_at: "2026-08-19T14:00:00Z",
            location: "",
          },
        ],
      },
    };

    // 3) Remaining ZodError inside recordShipmentEvidence (local datetime >100
    // chars passes z.iso.datetime({ local: true }) but fails text.max(100)) on
    // BOTH a normal order AND a parse fallback order -> isolated in savepoints
    // on both intake and retention capture paths!
    const overlongLocalTime = `2026-08-18T14:00:00.${"0".repeat(90)}`;
    const normalRemainingZodOrder = {
      ...syntheticOrder({
        id: "syn-zod-normal-3",
        placedAt: "2026-08-18T12:00:00Z",
        sellerName: "Synthetic Zod Normal",
        sellerDomain: "zod-normal.example",
        shopifyShopId: "shop-zod-3",
        shopifyOrderId: "ord-zod-3",
      }),
      fulfillment: {
        events: [
          {
            id: "ev-zod-normal",
            tracking_number: "TRACK-ZOD-3",
            type: "in_transit",
            occurred_at: overlongLocalTime,
          },
        ],
      },
    };
    const fallbackRemainingZodOrder = {
      ...syntheticOrder({
        id: "syn-zod-fallback-4",
        placedAt: "2026-08-17T12:00:00Z",
        sellerName: "Synthetic Zod Fallback",
        sellerDomain: "zod-fallback.example",
        shopifyShopId: "shop-zod-4",
        shopifyOrderId: "ord-zod-4",
      }),
      line_items: [
        {
          item: { id: "item-zod-fb", price: 1500, title: "   " },
          quantity: { total: 1 },
          totals: [{ type: "total", amount: 1500 }],
        },
      ],
      fulfillment: {
        events: [
          {
            id: "ev-zod-fallback",
            tracking_number: "TRACK-ZOD-4",
            type: "in_transit",
            occurred_at: overlongLocalTime,
          },
        ],
      },
    };

    // 4) Unretainable record containing NUL bytes in raw id & seller name ->
    // scrubbed before persisting into unresolvedSamples.
    const unretainableNulRecord = {
      id: "syn-nul\0-raw-5",
      source: "invalid_source_kind",
      seller: { name: "Broken\0Seller" },
    };

    // 5) Valid sibling order on the same page -> must commit and not roll back.
    const validSiblingOrder = syntheticOrder({
      id: "syn-ship-sibling-6",
      placedAt: "2026-08-16T12:00:00Z",
      sellerName: "Synthetic Good Sibling",
      sellerDomain: "good-sibling.example",
      shopifyShopId: "shop-sib-6",
      shopifyOrderId: "ord-sib-6",
    });

    const harness = makeShopTestEnv({
      searchOrders: async () => ({
        ok: true,
        data: {
          orders: [
            normalizedNormalOrder,
            fallbackBlankLocOrder,
            normalRemainingZodOrder,
            fallbackRemainingZodOrder,
            unretainableNulRecord,
            validSiblingOrder,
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
      );
      const step = await executeRunStepJob(ctx.db, {
        runId,
        purpose: "shop_sync",
      });
      expect(step).toEqual({ status: "terminal", runStatus: "completed" });

      const orders = await db.select().from(shopOrder);
      const byId = new Map(orders.map((o) => [o.shopOrderId, o]));

      // Normalized normal order and valid sibling both booked Purchases.
      expect(byId.get("syn-ship-norm-1")).toMatchObject({
        linkedPurchaseId: expect.any(String),
      });
      expect(byId.get("syn-ship-norm-1")?.sellerName).toBe(
        "Synthetic ShipNorm Co",
      );
      expect(byId.get("syn-ship-sibling-6")).toMatchObject({
        linkedPurchaseId: expect.any(String),
      });

      // Fallback blank-loc order, normal remaining-Zod order, and fallback
      // remaining-Zod order were all retained as raw ShopOrders without rolling
      // back siblings or pausing the Run.
      for (const unresolvedId of [
        "syn-ship-fallback-2",
        "syn-zod-normal-3",
        "syn-zod-fallback-4",
      ]) {
        expect(byId.get(unresolvedId)).toMatchObject({
          shopOrderId: unresolvedId,
          linkedPurchaseId: null,
        });
      }

      const [completed] = await db
        .select({ status: runTable.status, progress: runTable.progress })
        .from(runTable)
        .where(eq(runTable.id, runId));
      expect(completed?.status).toBe("completed");
      expect(completed?.progress).toMatchObject({
        shopSummary: {
          pagesFetched: 1,
          nativeOrders: 5,
          unresolvedOrders: 4,
          oldestPlacedAt: "2026-08-16T12:00:00.000Z",
        },
      });
      const serialized = JSON.stringify(completed?.progress);
      expect(serialized).not.toContain("\\u0000");
      expect(serialized).toContain("syn-nul-raw-5");
      expect(serialized).toContain("BrokenSeller");
    });
  });

  it("enforces the Shop history daily allowance: waits for fresh syncs, caps at 2 pages/day, and stops after a Shop refusal", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    let pageCalls = 0;
    let refuseNext = false;
    const harness = makeShopTestEnv({
      searchOrders: async () => {
        pageCalls += 1;
        if (refuseNext) {
          return {
            ok: false,
            code: "shop_rate_limited",
            retryAfterMs: 60_000,
            source: "http_429",
            detail: "429 from Shop",
          };
        }
        return {
          ok: true,
          data: {
            orders: [],
            shipments: [],
            pagination: { has_next_page: true, cursor: `cur-${pageCalls}` },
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

      // 1. Before tracking & incremental complete today, backfill waits without calling Shop.
      const beforeFresh = await executeRunStepJob(ctx.db, {
        runId,
        purpose: "shop_sync",
      });
      expect(beforeFresh).toMatchObject({
        status: "waiting",
        detail: "awaiting_fresh_orders",
      });
      expect(pageCalls).toBe(0);

      // 2. Once both tracking & incremental are current today, 2 pages run and the 3rd stops.
      await seedFreshShopSyncs(party.id);
      expect(
        await executeRunStepJob(ctx.db, { runId, purpose: "shop_sync" }),
      ).toMatchObject({ status: "waiting", detail: "shop_backfill_pace" });
      expect(
        await executeRunStepJob(ctx.db, { runId, purpose: "shop_sync" }),
      ).toMatchObject({ status: "waiting", detail: "shop_backfill_pace" });
      expect(pageCalls).toBe(2);

      const third = await executeRunStepJob(ctx.db, {
        runId,
        purpose: "shop_sync",
      });
      expect(third).toMatchObject({
        status: "waiting",
        detail: "daily_limit_reached",
      });
      expect(pageCalls).toBe(2);

      // 3. On a fresh day, an upstream refusal stops older pages immediately.
      await resetShopHistoryAllowance();
      refuseNext = true;
      await executeRunStepJob(ctx.db, { runId, purpose: "shop_sync" });
      expect(pageCalls).toBe(3);

      refuseNext = false;
      const afterRefusal = await executeRunStepJob(ctx.db, {
        runId,
        purpose: "shop_sync",
      });
      expect(afterRefusal).toMatchObject({
        status: "waiting",
        detail: "shop_refused_today",
      });
      expect(pageCalls).toBe(3);
    });
  });
});
