import {
  parseShortcodeFor,
  type LedgerPartyId,
} from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv, withCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import { shopSyncWindowReceipt, user } from "~/server/db/retained-tables";
import { run as runTable } from "~/server/db/schema";
import { externalAccountName } from "~/server/generic/external-account/client";
import type { ExternalAccountRpc } from "~/server/generic/external-account/rpc";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { createTestRequestContext } from "~/server/testing/request-context";

import { shopHandlers } from "./shop.server";
import { setShopSourcePause, shopSourcePauseReview } from "./source-pause";
import { startShopSync } from "./sync";

const ctx = withTestDb();
afterEach(() => setCfEnv(undefined));

const at = (day: number, min = 0) => new Date(Date.UTC(2026, 11, day, 18, min));
const receipt = (
  ledgerPartyId: LedgerPartyId,
  mode: "incremental" | "backfill" | "tracking",
  completedAt: Date,
  windowTo = at(15),
) => ({
  ledgerPartyId,
  mode,
  windowFrom: at(1),
  windowTo,
  nativeOrders: 1,
  emailOrders: 0,
  standaloneShipments: 0,
  linkedPurchases: 1,
  pagesFetched: 1,
  upstream429Count: 0,
  localDeferralCount: 0,
  completedAt,
});

const stub = (
  accountEmail: string,
  retryAfterMs: number,
  upstream429Count: number,
  localDeferralCount: number,
) => {
  const status = {
    connected: true,
    authMode: "device" as const,
    accountEmail,
    issue: null,
    retryAfterMs,
    device: null,
  };
  return fromPartial<ExternalAccountRpc>({
    status: async () => status,
    pollDevice: async () => status,
    gateState: async () => ({
      provider: "shop",
      connected: true,
      status: "open",
      retryAt: null,
      streak: 0,
      upstream429Count,
      localDeferralCount,
      lastUpstream429At: null,
      lastErrorDetail: null,
      updatedAt: null,
    }),
  });
};

async function createMemberPair(tag: string) {
  const db = getDb(ctx.db);
  const betaUid = testUserId(tag);
  await db.insert(user).values({
    id: betaUid,
    name: "Synthetic Beta",
    email: `${tag}@example.test`,
    emailVerified: true,
  });
  const member = (name: string, userId: typeof ctx.actor.userId) =>
    insertFieldsFixture(ctx.db, "ledgerParty", {
      name,
      kind: "member",
      userId,
    });
  const [alphaParty, betaParty] = await Promise.all([
    member("Synthetic Alpha", ctx.actor.userId),
    member("Synthetic Beta", betaUid),
  ]);
  const req = (userId: typeof ctx.actor.userId) => ({
    data: undefined,
    request: {
      principal: systemPrincipal(
        requireActor(createTestRequestContext(ctx.db, { auth: { userId } })),
      ),
      headers: new Headers(),
      signal: new AbortController().signal,
    },
  });
  return { db, betaUid, alphaParty, betaParty, req };
}

it("scopes per-mode Shop receipts and gate counters per member, including on connect", async () => {
  const { db, betaUid, alphaParty, betaParty, req } = await createMemberPair(
    "synthetic-shop-beta",
  );

  await db
    .insert(shopSyncWindowReceipt)
    .values([
      receipt(alphaParty.id, "backfill", at(20), at(10)),
      ...Array.from({ length: 35 }, (_, i) =>
        receipt(alphaParty.id, "incremental", at(24, i)),
      ),
    ]);

  const alphaRpc = stub("alpha@example.test", 60_000, 4, 7);
  const betaRpc = stub("beta@example.test", 0, 1, 2);
  const env = fromPartial<Env>({
    EXTERNAL_ACCOUNT: {
      getByName: (name: string) =>
        name === externalAccountName("shop", alphaParty.id)
          ? alphaRpc
          : betaRpc,
    },
  });

  await withCfEnv(env, async () => {
    const betaConnected = await shopHandlers.operations.pollDevice(
      req(betaUid),
    );
    expect(betaConnected).toMatchObject({
      ok: true,
      data: {
        connected: true,
        syncHealth: {
          upstream429Count: 1,
          localDeferralCount: 2,
          latestIncremental: null,
          latestBackfill: null,
        },
      },
    });

    await db
      .insert(shopSyncWindowReceipt)
      .values([
        receipt(betaParty.id, "backfill", at(2), at(3)),
        receipt(betaParty.id, "incremental", at(5)),
        ...Array.from({ length: 35 }, (_, i) =>
          receipt(betaParty.id, "tracking", at(25, i)),
        ),
      ]);
    const [betaStatus, alphaStatus] = await Promise.all([
      shopHandlers.operations.status(req(betaUid)),
      shopHandlers.operations.status(req(ctx.actor.userId)),
    ]);
    expect(betaStatus).toMatchObject({
      ok: true,
      data: {
        syncHealth: {
          upstream429Count: 1,
          localDeferralCount: 2,
          latestIncremental: { completedAt: at(5).toISOString() },
          latestBackfill: { windowTo: at(3).toISOString() },
        },
      },
    });
    expect(alphaStatus).toMatchObject({
      ok: true,
      data: {
        retryAfterMs: 60_000,
        syncHealth: {
          upstream429Count: 4,
          localDeferralCount: 7,
          latestIncremental: { completedAt: at(24, 34).toISOString() },
          latestBackfill: { windowTo: at(10).toISOString() },
          backfill: null,
        },
      },
    });
  });
});

it("reports member-scoped backfill progress/status/oldest, preserves dated scope, and pauses/resumes across disconnect and reconnect", async () => {
  const { db, betaUid, alphaParty, betaParty, req } = await createMemberPair(
    "synthetic-shop-backfill-beta",
  );

  let alphaConnected = true;
  const queued: unknown[] = [];
  const alphaStatusObj = () => ({
    connected: alphaConnected,
    authMode: alphaConnected ? ("device" as const) : null,
    accountEmail: alphaConnected ? "alpha@example.test" : null,
    issue: null,
    retryAfterMs: 0,
    device: null,
  });
  const alphaRpc = fromPartial<ExternalAccountRpc>({
    status: async () => alphaStatusObj(),
    disconnect: async () => {
      alphaConnected = false;
      return {
        provider: "shop",
        connected: false,
        hasCredentials: false,
        accountLabel: null,
        meta: null,
        updatedAt: null,
      };
    },
    pollDevice: async () => {
      alphaConnected = true;
      return alphaStatusObj();
    },
    gateState: async () => ({
      provider: "shop",
      connected: alphaConnected,
      status: alphaConnected ? "open" : "disconnected",
      retryAt: null,
      streak: 0,
      upstream429Count: 0,
      localDeferralCount: 0,
      lastUpstream429At: null,
      lastErrorDetail: null,
      updatedAt: null,
    }),
  });
  const betaRpc = stub("beta@example.test", 0, 0, 0);
  const env = fromPartial<Env>({
    EXTERNAL_ACCOUNT: {
      getByName: (name: string) =>
        name === externalAccountName("shop", alphaParty.id)
          ? alphaRpc
          : betaRpc,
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

  await withCfEnv(env, async () => {
    // Alpha starts a full-history backfill; Beta has a legacy dated backfill.
    const alphaRunId = await startShopSync(
      ctx.db,
      ctx.actor,
      alphaParty.id,
      "backfill",
    );
    await db
      .update(runTable)
      .set({
        progress: {
          attempt: 1,
          shopStepSeq: 2,
          shopSummary: {
            pagesFetched: 4,
            nativeOrders: 32,
            emailOrders: 3,
            standaloneShipments: 1,
            upstream429Count: 0,
            localDeferralCount: 0,
            unresolvedOrders: 1,
            oldestPlacedAt: "2023-05-11T10:00:00.000Z",
            lastPageAt: "2026-12-26T18:00:00.000Z",
          },
        },
      })
      .where(eq(runTable.id, alphaRunId));

    const betaActor = { ...ctx.actor, userId: betaUid };
    const betaRunId = await startShopSync(
      ctx.db,
      betaActor,
      betaParty.id,
      "backfill",
      false,
      "2026-01-01",
    );
    await db
      .update(runTable)
      .set({
        status: "completed",
        endedAt: at(22),
      })
      .where(eq(runTable.id, betaRunId));

    const [alphaStatus, betaStatus] = await Promise.all([
      shopHandlers.operations.status(req(ctx.actor.userId)),
      shopHandlers.operations.status(req(betaUid)),
    ]);

    expect(alphaStatus).toMatchObject({
      ok: true,
      data: {
        syncHealth: {
          backfill: {
            scope: "all",
            status: "running",
            from: null,
            to: null,
            pagesFetched: 4,
            nativeOrders: 32,
            emailOrders: 3,
            standaloneShipments: 1,
            unresolvedOrders: 1,
            oldestPlacedAt: "2023-05-11T10:00:00.000Z",
          },
        },
      },
    });
    expect(betaStatus).toMatchObject({
      ok: true,
      data: {
        syncHealth: {
          backfill: {
            scope: "dated",
            status: "completed",
            from: "2026-01-01",
          },
        },
      },
    });

    // Disconnecting Alpha pauses Alpha's running backfill to paused_auth and
    // still surfaces the paused backfill progress so auth loss never hides it.
    const disconnected = await shopHandlers.operations.disconnect(
      req(ctx.actor.userId),
    );
    expect(disconnected).toMatchObject({
      ok: true,
      data: {
        connected: false,
        syncHealth: {
          backfill: {
            scope: "all",
            status: "paused_auth",
            failureCode: "shop_disconnected",
            pagesFetched: 4,
            nativeOrders: 32,
            oldestPlacedAt: "2023-05-11T10:00:00.000Z",
          },
        },
      },
    });
    const [alphaPaused] = await db
      .select({ status: runTable.status, failureCode: runTable.failureCode })
      .from(runTable)
      .where(eq(runTable.id, alphaRunId));
    expect(alphaPaused).toEqual({
      status: "paused_auth",
      failureCode: "shop_disconnected",
    });

    // Reconnecting Alpha via pollDevice automatically resumes the paused_auth backfill.
    queued.length = 0;
    const reconnected = await shopHandlers.operations.pollDevice(
      req(ctx.actor.userId),
    );
    expect(reconnected).toMatchObject({
      ok: true,
      data: {
        connected: true,
        syncHealth: {
          backfill: {
            scope: "all",
            status: "running",
            oldestPlacedAt: "2023-05-11T10:00:00.000Z",
          },
        },
      },
    });
    expect(queued).toContainEqual(
      expect.objectContaining({
        kind: "run_step",
        runId: alphaRunId,
        purpose: "shop_sync",
        reason: "device_reconnected",
      }),
    );
  });
});

it("combines completed receipts and current in-progress window counts for legacy dated backfills without shopSummary", async () => {
  const { db, alphaParty, req } = await createMemberPair(
    "synthetic-shop-legacy-dated",
  );
  const alphaRpc = stub("legacy@example.test", 0, 0, 0);
  const env = fromPartial<Env>({
    EXTERNAL_ACCOUNT: { getByName: () => alphaRpc },
  });

  await withCfEnv(env, async () => {
    const runId = await startShopSync(
      ctx.db,
      ctx.actor,
      alphaParty.id,
      "backfill",
      false,
      "2026-01-01",
    );
    // Two completed prior windows in ShopSyncWindowReceipt (3 pages, 12 orders total)
    await db.insert(shopSyncWindowReceipt).values([
      {
        ...receipt(alphaParty.id, "backfill", at(10)),
        runId,
        pagesFetched: 2,
        nativeOrders: 8,
        emailOrders: 1,
        standaloneShipments: 1,
      },
      {
        ...receipt(alphaParty.id, "backfill", at(12), at(29)),
        runId,
        windowFrom: at(15),
        nativeOrders: 4,
      },
    ]);
    // Current in-progress window on shopCursor (no shopSummary yet): +2 pages, +5 orders
    await db
      .update(runTable)
      .set({
        progress: {
          attempt: 1,
          shopCursor: {
            from: "2026-01-29",
            to: "2026-02-11",
            cursor: "cur-mid",
            counts: {
              pagesFetched: 2,
              nativeOrders: 5,
              emailOrders: 2,
              standaloneShipments: 0,
              upstream429Count: 0,
              localDeferralCount: 0,
            },
          },
        },
      })
      .where(eq(runTable.id, runId));

    const inProgressStatus = await shopHandlers.operations.status(
      req(ctx.actor.userId),
    );
    expect(inProgressStatus).toMatchObject({
      ok: true,
      data: {
        syncHealth: {
          backfill: {
            scope: "dated",
            status: "running",
            pagesFetched: 5,
            nativeOrders: 17,
            emailOrders: 3,
            standaloneShipments: 1,
          },
        },
      },
    });

    // When cursor.done is true (receipt already written for that window), never double-count it.
    await db
      .update(runTable)
      .set({
        progress: {
          attempt: 1,
          shopCursor: {
            from: "2026-01-15",
            to: "2026-01-28",
            done: true,
            counts: {
              pagesFetched: 1,
              nativeOrders: 4,
              emailOrders: 0,
              standaloneShipments: 0,
              upstream429Count: 0,
              localDeferralCount: 0,
            },
          },
        },
      })
      .where(eq(runTable.id, runId));

    const doneCursorStatus = await shopHandlers.operations.status(
      req(ctx.actor.userId),
    );
    expect(doneCursorStatus).toMatchObject({
      ok: true,
      data: {
        syncHealth: {
          backfill: {
            pagesFetched: 3,
            nativeOrders: 12,
            emailOrders: 1,
            standaloneShipments: 1,
          },
        },
      },
    });
  });
});

it("creates a Shop backfill Run owned by the target member when started cross-member", async () => {
  const { db, betaUid, alphaParty, betaParty } = await createMemberPair(
    "synthetic-shop-cross-sync",
  );
  const alphaRpc = stub("alpha@example.test", 0, 0, 0);
  const betaRpc = stub("beta@example.test", 0, 0, 0);
  const env = fromPartial<Env>({
    EXTERNAL_ACCOUNT: {
      getByName: (name: string) =>
        name === externalAccountName("shop", alphaParty.id)
          ? alphaRpc
          : betaRpc,
    },
  });

  await withCfEnv(env, async () => {
    const betaShortcode = parseShortcodeFor("ledgerParty", betaParty.shortcode);
    const alphaReq = {
      data: { mode: "backfill" as const, member: betaShortcode },
      request: {
        principal: systemPrincipal(
          requireActor(
            createTestRequestContext(ctx.db, {
              auth: { userId: ctx.actor.userId },
            }),
          ),
        ),
        headers: new Headers(),
        signal: new AbortController().signal,
      },
    };

    const started = await shopHandlers.operations.syncNow(alphaReq);
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error("expected ok");

    const [createdRun] = await db
      .select({
        shortcode: runTable.shortcode,
        ledgerPartyId: runTable.ledgerPartyId,
        actorUserId: runTable.actorUserId,
        purpose: runTable.purpose,
      })
      .from(runTable)
      .where(eq(runTable.shortcode, started.data.run));

    expect(createdRun).toMatchObject({
      shortcode: started.data.run,
      ledgerPartyId: betaParty.id,
      actorUserId: betaUid,
      purpose: "shop_sync",
    });

    // Alpha's Shop status must NOT show Beta's backfill; Beta's MUST show it.
    const alphaStatus = await shopHandlers.operations.status({
      ...alphaReq,
      data: undefined,
    });
    const betaStatus = await shopHandlers.operations.status({
      ...alphaReq,
      data: { member: betaShortcode },
    });
    expect(alphaStatus).toMatchObject({
      ok: true,
      data: { syncHealth: { backfill: null } },
    });
    expect(betaStatus).toMatchObject({
      ok: true,
      data: { syncHealth: { backfill: { run: started.data.run } } },
    });
  });
});

it("reviews new Shop scans, preserves admitted retries, and resumes on the next sweep", async () => {
  const { db, alphaParty, betaParty } = await createMemberPair(
    "synthetic-shop-pause",
  );
  const context = requireActor(
    createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
  );
  const account = stub("synthetic-shop@example.test", 0, 0, 0);
  const env = fromPartial<Env>({
    EXTERNAL_ACCOUNT: { getByName: () => account },
  });
  await withCfEnv(env, async () => {
    const input = {};
    const first = await shopSourcePauseReview(context, input);
    const admitted = await startShopSync(
      ctx.db,
      ctx.actor,
      alphaParty.id,
      "incremental",
      true,
    );
    const retryAt = "2027-02-01T12:00:00.000Z";
    const progress = { attempt: 1, waitingUntil: retryAt };
    await db
      .update(runTable)
      .set({ progress })
      .where(eq(runTable.id, admitted!));

    const pause = (revision: string) =>
      setShopSourcePause(context, {
        intent: "pause",
        revision,
        reason: "Review scheduled import",
      });
    await expect(pause(first.revision)).rejects.toThrow(/refresh the review/i);
    const review = await shopSourcePauseReview(context, input);
    expect(review.scans).toContainEqual(expect.objectContaining({ retryAt }));
    const paused = await pause(review.revision);
    expect(paused.paused).toBe(true);
    await expect(
      startShopSync(ctx.db, ctx.actor, alphaParty.id, "tracking", true),
    ).resolves.toBeNull();
    await expect(
      startShopSync(ctx.db, ctx.actor, betaParty.id, "tracking", true),
    ).resolves.not.toBeNull();
    expect(
      await db
        .select({ progress: runTable.progress })
        .from(runTable)
        .where(eq(runTable.id, admitted!)),
    ).toEqual([{ progress }]);

    // Sync now is the pre-existing manual recovery path, including after a rollback.
    await expect(
      startShopSync(ctx.db, ctx.actor, alphaParty.id, "incremental"),
    ).resolves.toBe(admitted);
    const resumed = await setShopSourcePause(context, {
      intent: "resume",
      revision: paused.revision,
    });
    expect(resumed.paused).toBe(false);
    await expect(
      startShopSync(ctx.db, ctx.actor, alphaParty.id, "tracking", true),
    ).resolves.not.toBeNull();
  });
});

it("preserves non-Z timezone offsets in shopSourcePauseReview retryAt deadlines", async () => {
  const { db, alphaParty } = await createMemberPair("synthetic-shop-offset");
  const context = requireActor(
    createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
  );
  const account = stub("synthetic-offset@example.test", 0, 0, 0);
  const env = fromPartial<Env>({
    EXTERNAL_ACCOUNT: { getByName: () => account },
  });
  await withCfEnv(env, async () => {
    const admitted = await startShopSync(
      ctx.db,
      ctx.actor,
      alphaParty.id,
      "incremental",
      true,
    );
    const waitingUntil = "2027-02-01T12:00:00-08:00";
    await db
      .update(runTable)
      .set({ progress: { attempt: 1, waitingUntil } })
      .where(eq(runTable.id, admitted!));

    const withWaiting = await shopSourcePauseReview(context, {});
    expect(withWaiting.scans).toContainEqual(
      expect.objectContaining({ retryAt: waitingUntil }),
    );

    const deferredUntil = "2027-02-02T09:30:00+02:00";
    await db
      .update(runTable)
      .set({ progress: sql`${JSON.stringify({ deferredUntil })}::jsonb` })
      .where(eq(runTable.id, admitted!));

    const withDeferred = await shopSourcePauseReview(context, {});
    expect(withDeferred.scans).toContainEqual(
      expect.objectContaining({ retryAt: deferredUntil }),
    );
    expect(withDeferred.revision).not.toBe(withWaiting.revision);
  });
});
