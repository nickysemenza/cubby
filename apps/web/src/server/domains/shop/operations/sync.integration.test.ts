import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { expect, it, vi } from "vitest";

import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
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
import { createKernel, defineModule } from "~/server/kernel/api";
import { runOnePass } from "~/server/kernel/pass";
import { readPasses } from "~/server/kernel/pass.fixtures";
import { runExecutePass } from "~/server/workflows/runs/run-pass";

import { mapShopOrder } from "../policy/order";
import { shopOrderFixture } from "../policy/order.fixtures";
import { shopShipmentCaptures } from "../policy/shipments";
import { intakeShopOrder } from "./order-intake";
import type { ShopAccountRpc } from "./rpc";
import { startShopSync } from "./sync";

const searchOrders = vi.fn<ShopAccountRpc["searchOrders"]>();
function nextPage() {
  return withCfEnv(
    fromPartial<Env>({
      SHOP_ACCOUNT: { getByName: () => fromPartial({ searchOrders }) },
    }),
    () => runOnePass(ctx.db, kernel.registry),
  );
}
const ctx = withTestDb();
const kernel = createKernel([
  defineModule({ name: "shop-test", passes: [runExecutePass] }),
]);
it("parks a limited page with its cursor and keeps the Run running", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const id = await startShopSync(ctx.db, ctx.actor, party.id, "incremental");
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
  expect(stored?.availableAt?.getTime()).toBeGreaterThanOrEqual(
    before + 60_000,
  );
  expect(stored?.availableAt?.getTime()).toBeLessThanOrEqual(
    Date.now() + 60_000,
  );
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
  const beforeFirst = Date.now();
  await nextPage();
  const [paced] = await readPasses(ctx.db, {
    name: runExecutePass.name,
    runId: id,
  });
  expect(paced?.availableAt?.getTime()).toBeGreaterThanOrEqual(
    beforeFirst + 60_000,
  );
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
  expect(stored?.availableAt?.getTime()).toBeGreaterThanOrEqual(
    before + 65_000,
  );
});
