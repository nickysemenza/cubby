import orderIdentityVectors from "@cubby/schemas/golden-vectors/order-identity.json";
import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  canonicalOrderId,
  normalizeOrderKey,
} from "@cubby/schemas/purchase-order-identity";
import { describe, expect, it } from "vite-plus/test";

import {
  explicitReceiptTarget,
  namesOnlyOtherOrders,
  resolvePurchaseOwner,
  withoutStoreName,
} from "./order-identity";

const uploader = parseEntityId(
  "ledgerParty",
  "10000000-0000-4000-8000-000000000001",
);
const owner = parseEntityId(
  "ledgerParty",
  "10000000-0000-4000-8000-000000000002",
);
const vendorId = parseEntityId(
  "vendor",
  "10000000-0000-4000-8000-000000000003",
);
const target = {
  id: "10000000-0000-4000-8000-000000000004",
  vendorId,
  orderId: "SYNTHETIC-ORDER",
  date: "2026-09-01",
  deletedAt: null,
  shortcode: "synthetic-purchase",
};
const request = {
  vendorId,
  orderId: target.orderId,
  date: target.date,
  partyId: uploader,
};
const candidates = { purchases: [target], partyOf: () => owner };

describe("receipt photo target ownership", () => {
  it("accepts a member's explicit selection of another member's Purchase", () => {
    const receiptTargetId = explicitReceiptTarget("receipt_photo", target.id);
    expect(
      resolvePurchaseOwner(
        { ...request, explicit: target.id, receiptTargetId },
        candidates,
      ),
    ).toEqual({ kind: "existing", purchase: target });
  });

  it("fences an untargeted receipt's inferred owner at prepare and commit", () => {
    const receiptTargetId = explicitReceiptTarget("receipt_photo", null);
    for (const explicit of [null, target.id]) {
      expect(
        resolvePurchaseOwner(
          { ...request, explicit, receiptTargetId },
          candidates,
        ),
      ).toMatchObject({ kind: "review", reason: "other_party" });
    }
  });

  it.each([
    "mail_message",
    "mail_attachment",
    "shop_order",
    "browser_order",
    "vendor_export",
  ] as const)("fences an explicitly targeted %s source", (kind) => {
    const receiptTargetId = explicitReceiptTarget(kind, target.id);
    expect(
      resolvePurchaseOwner(
        { ...request, explicit: target.id, receiptTargetId },
        candidates,
      ),
    ).toMatchObject({ kind: "review", reason: "other_party" });
  });

  it("refuses an explicit receipt target with a conflicting order identity", () => {
    expect(
      resolvePurchaseOwner(
        {
          ...request,
          orderId: "DIFFERENT-ORDER",
          explicit: target.id,
          receiptTargetId: explicitReceiptTarget("receipt_photo", target.id),
        },
        candidates,
      ),
    ).toMatchObject({ kind: "review", reason: "target_conflict" });
  });
});

describe("an order number with the store's name before it", () => {
  it.each([
    "SYNTHETICSTORE-864213",
    "Synthetic-Store #864213",
    "synthetic store 864213",
    "Order #864213",
  ])("reads %s as the bare number", (orderId) => {
    expect(withoutStoreName(orderId, "Synthetic Store")).toBe("864213");
  });

  it.each([
    // Parts of one marketplace order, and a subscription's periods.
    "A-864213-1",
    "A-864213-2",
    "864213-1",
    "864213..12",
    "SYNTHETICSTORE-864213-2",
    // A combined order, a return, and another store's name.
    "111111, 222222",
    "RMA-864213",
    "OTHERSTORE-864213",
    // The digits end a longer number, or are too few.
    "SYNTHETICSTORE-9864213X",
    "SYNTHETICSTORE864213",
    "SYNTHETICSTORE-4213",
  ])("keeps %s apart", (orderId) => {
    expect(withoutStoreName(orderId, "Synthetic Store")).toBe(
      orderId.toUpperCase(),
    );
  });

  it("takes no sign for the name of a store without letters", () => {
    expect(withoutStoreName("*-864213", "***")).toBe("*-864213");
  });
});

it("compares shipment suffixes before dropping a store prefix", () => {
  const own = { store: "Store", numbers: ["STORE-12345"] };
  expect(namesOnlyOtherOrders(["STORE-12345-2"], own)).toBe(false);
  expect(namesOnlyOtherOrders(["STORE-12346-2"], own)).toBe(true);
});

describe("order-identity golden vectors", () => {
  it.each(orderIdentityVectors.vectors)(
    "normalizes $input",
    ({ input, canonical, key }) => {
      expect(canonicalOrderId(input)).toBe(canonical);
      expect(normalizeOrderKey(input)).toBe(key);
    },
  );
});
