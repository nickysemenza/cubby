import { retailerPreviewInput } from "@cubby/schemas/retailer-capture";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";

import { readRetailerPreview } from "./retailer-preview";

const ctx = withTestDb();

it("previews an order on the Purchase with its strict order key, never a split or an unreadable one", async () => {
  const vendor = await insert(ctx.db, "vendor", { name: "Synthetic retailer" });
  const purchase = (orderId: string) =>
    insert(ctx.db, "purchase", { vendorId: vendor.id, orderId });
  const [labelled, split] = await Promise.all([
    purchase("Order #SYN-1001"),
    purchase("SYN-1001-2"),
    purchase("SYN1001"),
    purchase("#"),
  ]);
  const { orders } = await readRetailerPreview(
    ctx.db,
    retailerPreviewInput.parse({
      orders: ["syn-1001", "#SYN-1001-2", "SYN-10-01", "Order #"].map(
        (orderId) => ({ vendorId: vendor.shortcode, orderId }),
      ),
    }),
  );
  expect(
    orders.map((order) => order.purchaseCandidates.map((p) => p.purchaseId)),
  ).toEqual([[labelled.shortcode], [split.shortcode], [], []]);
});
