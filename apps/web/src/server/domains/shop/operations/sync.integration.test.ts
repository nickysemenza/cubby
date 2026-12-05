import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { expect, it, vi } from "vitest";

import {
  householdDateTime,
  householdLocalDate,
  quietHoursEnd,
  shiftPlainDate,
} from "~/lib/household-date";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { withCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import { kernelPass } from "~/server/db/kernel-schema";
import {
  purchase,
  shopOrder,
  shopSyncWindowReceipt,
  shipment,
  shipmentObservation,
  shipmentSourceCapture,
  run,
} from "~/server/db/schema";
import { readConvergence } from "~/server/domains/observability/repo/purchases";
import { memberImportWorld } from "~/server/domains/purchase-import/operations/order-import.fixtures";
import { readRun } from "~/server/domains/run/repo/ai-work-state";
import { recordShipmentEvidence } from "~/server/domains/shipment/repo/evidence";
import {
  createKernel,
  defineModule,
  definePass,
  startPass,
} from "~/server/kernel/api";
import { nextWakeSql } from "~/server/kernel/claim";
import { runOnePass } from "~/server/kernel/pass";
import { PASS_DAYLIGHT_KEY } from "~/server/kernel/pass-timing";
import { readPasses } from "~/server/kernel/pass.fixtures";
import { runExecutePass } from "~/server/workflows/runs/run-pass";

import { mapShopOrder } from "../policy/order";
import { shopOrderFixture } from "../policy/order.fixtures";
import { shopShipmentCaptures } from "../policy/shipments";
import { intakeShopOrder } from "./order-intake";
import type { ShopAccountRpc } from "./rpc";
import { startShopSync } from "./sync";

const searchOrders = vi.fn<ShopAccountRpc["searchOrders"]>();
const schedulePendingFetch = vi.fn<ShopAccountRpc["schedulePendingFetch"]>(
  async () => {},
);
const consumePrefetchedOrders = vi.fn<
  ShopAccountRpc["consumePrefetchedOrders"]
>(async () => null);
const cancelPendingFetch = vi.fn<ShopAccountRpc["cancelPendingFetch"]>(
  async () => {},
);
async function isPassParked(runId: string) {
  const { rows } = await getDb(ctx.db).execute<{ parked: boolean }>(
    sql`SELECT NOT isfinite("availableAt") AS parked FROM "Pass" WHERE name = ${runExecutePass.name} AND key = ${runId}`,
  );
  return rows[0]?.parked === true;
}
function nextPage() {
  return withCfEnv(
    fromPartial<Env>({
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
    () => runOnePass(ctx.db, kernel.registry),
  );
}
const ctx = withTestDb();
const kernel = createKernel([
  defineModule({ name: "shop-test", passes: [runExecutePass] }),
]);
it("parks a limited page in Postgres and hands retries to the Shop DO", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const id = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  schedulePendingFetch.mockClear();
  consumePrefetchedOrders.mockReset().mockResolvedValue(null);
  searchOrders.mockReset().mockResolvedValue({
    ok: false,
    code: "shop_rate_limited",
    source: "http_429",
    retryAfterMs: 60_000,
  });
  const before = Date.now();
  expect(await nextPage()).toBe(true);
  const [stored] = await readPasses(ctx.db, {
    name: runExecutePass.name,
    runId: id,
  });
  expect(stored).toMatchObject({
    waitCause: "rate_limited",
    attempts: 0,
    cursor: { runId: id, purpose: "shop_sync" },
  });
  expect(await isPassParked(id)).toBe(true);
  const nextWake = await getDb(ctx.db).execute<{ next: string | null }>(
    sql`SELECT ${await nextWakeSql(kernel.registry, { only: "immediate" })} AS next`,
  );
  expect(nextWake.rows[0]?.next).toBeNull();
  expect(schedulePendingFetch).toHaveBeenCalledExactlyOnceWith({
    runId: id,
    generation: 1,
    mode: "incremental",
    request: {
      filters: { status: "in_progress" },
      pagination: { limit: 10 },
    },
    readyAt: expect.any(Number),
  });
  expect(
    schedulePendingFetch.mock.calls[0]?.[0].readyAt,
  ).toBeGreaterThanOrEqual(before + 60_000);
  expect(await readRun(ctx.db, id)).toMatchObject({
    status: "running",
    failureCode: null,
  });
  expect(searchOrders).toHaveBeenCalledExactlyOnceWith({
    filters: { status: "in_progress" },
    pagination: { limit: 10 },
  });
});
it("follows pagination and books through the claimed run", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const id = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  searchOrders
    .mockReset()
    .mockResolvedValueOnce({
      ok: true,
      data: {
        orders: [shopOrderFixture()],
        pagination: { has_next_page: true, cursor: "synthetic-page" },
      },
    })
    .mockResolvedValueOnce({
      ok: true,
      data: { orders: [], pagination: { has_next_page: false } },
    })
    .mockResolvedValueOnce({
      ok: true,
      data: { orders: [shopOrderFixture()] },
    });
  await nextPage();
  await nextPage();
  await nextPage();
  expect(searchOrders.mock.calls[2]?.[0].filters).toMatchObject({
    status: "all",
    date: { from: expect.any(String), to: expect.any(String) },
  });
  expect(searchOrders.mock.calls[1]?.[0].pagination).toEqual({
    cursor: "synthetic-page",
    limit: 10,
  });
  expect(await readRun(ctx.db, id)).toMatchObject({
    status: "completed",
    imported: 1,
  });
  expect(
    await getDb(ctx.db).select().from(shopSyncWindowReceipt),
  ).toMatchObject([
    {
      runId: id,
      ledgerPartyId: party.id,
      pagesFetched: 1,
      nativeOrders: 1,
      linkedPurchases: 1,
      upstream429Count: 0,
      localDeferralCount: 0,
    },
  ]);
  expect(await getDb(ctx.db).select().from(purchase)).toMatchObject([
    { statedTotal: 1500n },
  ]);
});

it("slices backfill by inclusive placement date and retains the next slice on a refusal", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const to = householdLocalDate();
  const from = shiftPlainDate(to, -15);
  const id = await startShopSync(
    ctx.db,
    ctx.actor,
    party.id,
    "backfill",
    false,
    from,
  );
  searchOrders
    .mockReset()
    .mockResolvedValueOnce({
      ok: true,
      data: {
        orders: [],
        shipments: [{ id: "synthetic-package" }],
        pagination: { has_next_page: false },
      },
    })
    .mockResolvedValueOnce({
      ok: false,
      code: "shop_rate_limited",
      source: "local_gate",
      retryAfterMs: 50000,
    });
  schedulePendingFetch.mockClear();
  consumePrefetchedOrders.mockReset().mockResolvedValue(null);
  const beforeFirst = Date.now();
  await nextPage();
  expect(await isPassParked(id)).toBe(true);
  expect(schedulePendingFetch).toHaveBeenCalledWith(
    expect.objectContaining({
      runId: id,
      mode: "backfill",
      request: {
        filters: { status: "all", date: { from: shiftPlainDate(to, -1), to } },
        pagination: { limit: 10 },
      },
    }),
  );
  expect(
    schedulePendingFetch.mock.calls[0]?.[0].readyAt,
  ).toBeGreaterThanOrEqual(beforeFirst + 60_000);
  await getDb(ctx.db)
    .update(kernelPass)
    .set({ availableAt: new Date(0) })
    .where(eq(kernelPass.runId, id));
  await nextPage();
  expect(searchOrders.mock.calls.map(([request]) => request.filters)).toEqual([
    { status: "all", date: { from, to: shiftPlainDate(to, -2) } },
    { status: "all", date: { from: shiftPlainDate(to, -1), to } },
  ]);
  const [stored] = await readPasses(ctx.db, {
    name: runExecutePass.name,
    runId: id,
  });
  expect(stored).toMatchObject({
    waitCause: "rate_limited",
    cursor: {
      page: {
        from: shiftPlainDate(to, -1),
        to,
        counts: { localDeferralCount: 1, upstream429Count: 0 },
      },
    },
  });
  expect(await getDb(ctx.db).select().from(shopOrder)).toMatchObject([
    { source: "shipment", linkedPurchaseId: null },
  ]);
  expect(await getDb(ctx.db).select().from(purchase)).toEqual([]);
});

const syntheticEvent = {
  type: "in_transit",
  tracking_number: "SYNTHETIC-TRACK-42",
  carrier: "Synthetic Parcel",
  occurred_at: "2026-09-03T10:00:00Z",
  description: "Scan /details?key=synthetic-secret",
};

it("converges Shop order, email order and standalone tracking snapshots onto the purchased package", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const carrier = await insertFieldsFixture(ctx.db, "vendor", {
    name: syntheticEvent.carrier,
  });
  await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  const raw = shopOrderFixture();
  const page = {
    orders: [
      { ...raw, fulfillment: { events: [syntheticEvent] } },
      {
        ...raw,
        id: "synthetic-email",
        source: "email",
        fulfillment: {
          events: [
            {
              ...syntheticEvent,
              type: "out_for_delivery",
              occurred_at: "2026-09-04T10:00:00Z",
            },
          ],
        },
      },
    ],
    shipments: [
      {
        id: "synthetic-parcel",
        ...syntheticEvent,
        type: "delivered",
        occurred_at: "2026-09-05T10:00:00Z",
      },
    ],
  };
  searchOrders.mockReset().mockResolvedValue({ ok: true, data: page });
  await nextPage();
  await nextPage();
  const q = getDb(ctx.db);
  const [booked] = await q.select().from(purchase);
  expect(booked).toBeDefined();
  expect(await q.select().from(shipment)).toMatchObject([
    {
      trackingNumber: syntheticEvent.tracking_number,
      carrierId: carrier.id,
      purchaseId: booked!.id,
    },
  ]);
  expect(await readConvergence(ctx.db)).toMatchObject({
    total: 1,
    singleSource: 1,
    recent: [
      {
        hasShop: true,
        shopOriginIndependent: true,
        hasShipment: true,
        hasBank: false,
      },
    ],
  });
  const captures = await q.select().from(shipmentSourceCapture);
  expect(captures).toHaveLength(3);
  const observations = await q.select().from(shipmentObservation);
  expect(observations.map((row) => row.event.kind).sort()).toEqual([
    "delivered",
    "in_transit",
    "out_for_delivery",
  ]);
  expect(JSON.stringify([captures, observations])).not.toMatch(
    /synthetic-secret|[?&]key=/u,
  );
});

it("refuses foreign Shop orders, other Run purposes and inactive Shop Runs", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const foreign = await insertFieldsFixture(ctx.db, "ledgerParty", {
    name: "Synthetic other",
    kind: "member",
  });
  const id = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  const submit = async (owner: typeof party.id) =>
    intakeShopOrder(
      ctx.db,
      ctx.actor,
      owner,
      id,
      await mapShopOrder({ id: "synthetic-package", ...syntheticEvent }, true),
    );
  await expect(submit(foreign.id)).rejects.toThrow(/does not own/);
  const q = getDb(ctx.db);
  await q.update(run).set({ purpose: "mail_discovery" }).where(eq(run.id, id));
  await expect(submit(party.id)).rejects.toThrow(/does not own/);
  await q
    .update(run)
    .set({ purpose: "shop_sync", status: "completed" })
    .where(eq(run.id, id));
  await expect(submit(party.id)).rejects.toThrow(/no longer running/);
  expect(await q.select().from(shipmentSourceCapture)).toEqual([]);
  expect(await q.select().from(shopOrder)).toEqual([]);
});

it("requires retained Shop evidence even for a running sync owned by the member", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const id = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
  const mapped = await mapShopOrder(
    { id: "synthetic-standalone", ...syntheticEvent },
    true,
  );
  await intakeShopOrder(ctx.db, ctx.actor, party.id, id, mapped);
  const q = getDb(ctx.db);
  const [row] = await q.select().from(shopOrder);
  const [packet] = shopShipmentCaptures(
    mapped.row.rawPayload,
    row!.lastSyncedAt,
    parseShortcodeFor("shopOrder", row!.shortcode),
  );
  const input = { ...packet!, purchaseId: null };
  await expect(
    recordShipmentEvidence(ctx.db, input, ctx.actor),
  ).rejects.toThrow(/active Shop sync/);
  const actor = { ...ctx.actor, runId: id };
  expect(await recordShipmentEvidence(ctx.db, input, actor)).toMatchObject({
    repeatedObservations: 1,
  });
  const injected = {
    ...input,
    source: {
      ...input.source,
      content: "/orders/example?key=synthetic-secret",
    },
  };
  await expect(recordShipmentEvidence(ctx.db, injected, actor)).rejects.toThrow(
    /must match/,
  );
  expect(await q.select().from(shipmentSourceCapture)).toHaveLength(1);
});

it("bisects backfill slices on upstream_response_rejected and skips only an unrecoverable day", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const to = householdLocalDate();
  const d0 = shiftPlainDate(to, -3);
  const poisonedDay = shiftPlainDate(to, -2);
  const id = await startShopSync(
    ctx.db,
    ctx.actor,
    party.id,
    "backfill",
    false,
    d0,
  );
  searchOrders.mockReset().mockImplementation(async (request) => {
    const range = request.filters?.date;
    if (
      range?.from &&
      range.to &&
      range.from <= poisonedDay &&
      range.to >= poisonedDay
    ) {
      return {
        ok: false,
        code: "upstream_response_rejected",
        detail: "synthetic malformed order",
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
  });

  const q = getDb(ctx.db);
  for (let step = 0; step < 20; step++) {
    const [owner] = await q.select().from(run).where(eq(run.id, id));
    if (owner?.status === "completed") break;
    if (!(await nextPage())) {
      await q
        .update(kernelPass)
        .set({ availableAt: new Date(0) })
        .where(eq(kernelPass.runId, id));
    }
  }

  const [completed] = await q.select().from(run).where(eq(run.id, id));
  expect(completed?.status).toBe("completed");
  const receipts = await q
    .select()
    .from(shopSyncWindowReceipt)
    .where(eq(shopSyncWindowReceipt.runId, id));
  expect(receipts).toHaveLength(2);
  expect(
    searchOrders.mock.calls.filter(
      ([req]) =>
        req.filters?.date?.from === poisonedDay &&
        req.filters?.date?.to === poisonedDay,
    ),
  ).toHaveLength(2);
});

it("counts upstream_tool rate limits, records refusal detail, and yields backfill behind incremental", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const to = householdLocalDate();
  const from = shiftPlainDate(to, -3);
  const id = await startShopSync(
    ctx.db,
    ctx.actor,
    party.id,
    "backfill",
    false,
    from,
  );
  schedulePendingFetch.mockClear();
  consumePrefetchedOrders.mockReset().mockResolvedValue(null);
  searchOrders.mockReset().mockResolvedValue({
    ok: false,
    code: "shop_rate_limited",
    source: "upstream_tool",
    retryAfterMs: 60_000,
    detail: "Synthetic quota exceeded",
  });
  const before = Date.now();
  expect(await nextPage()).toBe(true);
  const [stored] = await readPasses(ctx.db, {
    name: runExecutePass.name,
    runId: id,
  });
  expect(stored).toMatchObject({
    waitCause: "rate_limited",
    cursor: {
      page: {
        counts: { upstream429Count: 1, localDeferralCount: 0 },
        lastRateLimit: {
          source: "upstream_tool",
          retryAfterMs: 60_000,
          detail: "Synthetic quota exceeded",
        },
      },
    },
  });
  expect(await isPassParked(id)).toBe(true);
  expect(
    schedulePendingFetch.mock.calls[0]?.[0].readyAt,
  ).toBeGreaterThanOrEqual(before + 65_000);
});

it("consumes prefetched DO orders without repeating searchOrders", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const to = householdLocalDate();
  const id = await startShopSync(
    ctx.db,
    ctx.actor,
    party.id,
    "backfill",
    false,
    to,
  );
  schedulePendingFetch.mockClear();
  searchOrders.mockReset();
  consumePrefetchedOrders.mockReset().mockResolvedValueOnce({
    ok: true,
    data: {
      orders: [shopOrderFixture()],
      pagination: { has_next_page: false },
    },
  });
  expect(await nextPage()).toBe(true);
  expect(searchOrders).not.toHaveBeenCalled();
  expect(await readRun(ctx.db, id)).toMatchObject({
    status: "completed",
    imported: 1,
  });
});

it("releases overnight admission when a member-started Run stalls during quiet hours (ADR 0030)", async () => {
  const clock = Symbol.for("cubby.test.admission-clock-offset");
  const holder = globalThis as { [clock]?: number };
  const targetNight = householdDateTime(householdLocalDate(), 1 * 60);
  holder[clock] = targetNight.getTime() - Date.now();
  try {
    const morning = quietHoursEnd();
    expect(morning).not.toBeNull();

    // 1. Member-started Shop backfill parked on rate_limited releases admission overnight.
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const id = await startShopSync(
      ctx.db,
      ctx.actor,
      party.id,
      "backfill",
      false,
      householdLocalDate(),
    );
    schedulePendingFetch.mockClear();
    consumePrefetchedOrders.mockReset().mockResolvedValue(null);
    searchOrders.mockReset().mockResolvedValue({
      ok: false,
      code: "shop_rate_limited",
      source: "upstream_tool",
      retryAfterMs: 60_000,
      detail: "Synthetic night 429",
    });
    expect(await nextPage()).toBe(true);
    const [shopRow] = await getDb(ctx.db)
      .select({
        admittedAt: kernelPass.admittedAt,
        waitCause: kernelPass.waitCause,
        cursor: kernelPass.cursor,
      })
      .from(kernelPass)
      .where(eq(kernelPass.runId, id));
    expect(shopRow?.admittedAt).toBeNull();
    expect(shopRow?.waitCause).toBe("rate_limited");
    expect(shopRow?.cursor).toMatchObject({
      [PASS_DAYLIGHT_KEY]: expect.any(String),
    });

    // 2. Any member-promoted Pass with a timed capacity wait parks until 07:00 PT with no immediate wake.
    const stalledPass = definePass({
      name: "synthetic.stalled-overnight",
      async run(_db, cursor) {
        return {
          cursor,
          done: false,
          availableAt: new Date(Date.now() + 60_000),
          waitCause: "provider_capacity",
        };
      },
    });
    const localKernel = createKernel([
      defineModule({ name: "quiet-stall-test", passes: [stalledPass] }),
    ]);
    await startPass(ctx.db, stalledPass, {
      key: "member-job",
      cursor: { step: 1 },
      memberRequested: true,
    });
    expect(await runOnePass(ctx.db, localKernel.registry)).toBe(true);
    const [stalledRow] = await getDb(ctx.db)
      .select({
        admittedAt: kernelPass.admittedAt,
        availableAt: kernelPass.availableAt,
        waitCause: kernelPass.waitCause,
        cursor: kernelPass.cursor,
      })
      .from(kernelPass)
      .where(eq(kernelPass.name, stalledPass.name));
    expect(stalledRow?.admittedAt).toBeNull();
    expect(stalledRow?.waitCause).toBe("provider_capacity");
    expect(stalledRow?.cursor).toMatchObject({
      [PASS_DAYLIGHT_KEY]: expect.any(String),
    });
    expect(stalledRow?.availableAt?.getTime()).toBeGreaterThanOrEqual(
      morning!.getTime() - 1_000,
    );
    const immediateNext = await getDb(ctx.db).execute<{ next: string | null }>(
      sql`SELECT ${await nextWakeSql(localKernel.registry, { only: "immediate" })} AS next`,
    );
    expect(immediateNext.rows[0]?.next).toBeNull();
  } finally {
    delete holder[clock];
  }
});
