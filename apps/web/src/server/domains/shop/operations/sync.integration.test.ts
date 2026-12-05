import { fromPartial } from "@total-typescript/shoehorn";
import { withTestDb } from "tooling/test-setup";
import { expect, it, vi } from "vitest";

import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { withCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import { purchase, shopOrder } from "~/server/db/schema";
import { memberImportWorld } from "~/server/domains/purchase-import/operations/order-import.fixtures";
import { readRun } from "~/server/domains/run/repo/ai-work-state";
import { createKernel, defineModule } from "~/server/kernel/api";
import { runOnePass } from "~/server/kernel/pass";
import { readPasses } from "~/server/kernel/pass.fixtures";
import { runExecutePass } from "~/server/workflows/runs/run-pass";

import { shopOrderFixture } from "../policy/order.fixtures";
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
    .mockResolvedValue({
      ok: true,
      data: { orders: [], pagination: { has_next_page: false } },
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
      retryAfterMs: 50000,
    });
  await nextPage();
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
    cursor: { page: { from: shiftPlainDate(to, -1), to } },
  });
  expect(await getDb(ctx.db).select().from(shopOrder)).toMatchObject([
    { source: "shipment", linkedPurchaseId: null },
  ]);
  expect(await getDb(ctx.db).select().from(purchase)).toEqual([]);
});
