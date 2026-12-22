import { purchaseRepairRunInput } from "@cubby/schemas/browser-repair";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";

import { unassignedOrders } from "./unassigned-orders";

const ctx = withTestDb();

it("matches a page order to a stored label, under the page's own key and never a split", async () => {
  const vendor = await insert(ctx.db, "vendor", { name: "Synthetic retailer" });
  const party = await insert(ctx.db, "ledgerParty", {
    name: "Synthetic member",
    kind: "member",
    userId: ctx.actor.userId,
  });
  const account = await insert(ctx.db, "vendorAccount", {
    vendorId: vendor.id,
    ledgerPartyId: party.id,
  });
  const purchase = (orderId: string) =>
    insert(ctx.db, "purchase", { vendorId: vendor.id, orderId });
  const labelled = await purchase("Order #SYN-1001");
  await purchase("SYN-1002-2");
  await purchase("#");
  const target = purchaseRepairRunInput.parse({
    kind: "purchase_repair",
    targetKind: "vendor_account",
    mode: "investigate",
    vendorAccountId: account.id,
    vendorAccountShortcode: account.shortcode,
    vendorId: vendor.id,
    vendorName: "Synthetic retailer",
    initialUrl: null,
    allowedOrigins: [],
  });
  const seen = (key: string) => ({
    key,
    text: "",
    url: "https://shop.example/orders",
    date: null,
  });
  expect(
    await unassignedOrders(
      ctx.db,
      target,
      ["#SYN-1001", "SYN-1002", "#"].map(seen),
    ),
  ).toEqual([{ orderId: "#SYN-1001", purchaseShortcode: labelled.shortcode }]);
});
