import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";

import {
  matchUndoneOrder,
  recordUndoneOrder,
  releaseUndoneOrder,
} from "./itemization-undo";

const ctx = withTestDb();

it("releases every current identity of the reitemized receipt and only that purchase", async () => {
  const vendor = await insert(ctx.db, "vendor", {
    name: "Synthetic receipt store",
  });
  const first = await insert(ctx.db, "purchase", { vendorId: vendor.id });
  const second = await insert(ctx.db, "purchase", { vendorId: vendor.id });
  const alias = {
    source: "synthetic",
    kind: "platform_order_id" as const,
    value: "alias-first",
  };
  const otherAlias = { ...alias, value: "alias-second" };
  const order = { orderId: "SYN-UNDO", orderAliases: [alias] };
  const facts = {
    vendorId: vendor.id,
    date: "2026-01-15",
    totalMinor: 1000,
    ledgerPartyId: null,
  };
  await recordUndoneOrder(
    ctx.db,
    ctx.actor,
    { ...order, orderAliases: [otherAlias] },
    {
      ...facts,
      purchaseId: second.id,
      receiptRef: "second-receipt",
    },
  );
  await recordUndoneOrder(ctx.db, ctx.actor, order, {
    ...facts,
    purchaseId: first.id,
    receiptRef: "first-receipt",
  });

  const scope = { vendorIds: [vendor.id], ledgerPartyId: null };
  const matchAlias = (orderAlias: typeof alias) =>
    matchUndoneOrder(ctx.db, {
      ...scope,
      candidate: {
        orderId: "SYN-ALTERNATE-NUMBER",
        orderAliases: [orderAlias],
      },
      linkedPurchaseId: null,
      hasMemberTarget: false,
      booking: { date: facts.date, totalMinor: 1000n },
    });
  expect(await matchAlias(alias)).toBe("undone");
  expect(await matchAlias(otherAlias)).toBe("undone");

  await releaseUndoneOrder(
    ctx.db,
    ctx.actor,
    { ...scope, candidate: { orderId: order.orderId } },
    [first.id],
  );

  expect(await matchAlias(alias)).toBeNull();
  expect(await matchAlias(otherAlias)).toBe("undone");
});
