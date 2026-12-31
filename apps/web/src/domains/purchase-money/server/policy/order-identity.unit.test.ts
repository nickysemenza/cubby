import orderIdentityVectors from "@cubby/schemas/golden-vectors/order-identity.json";
import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  canonicalOrderId,
  normalizeOrderKey,
} from "@cubby/schemas/purchase-order-identity";
import { describe, expect, it } from "vite-plus/test";

import {
  checkPurchaseMergeSet,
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

describe("checkPurchaseMergeSet cross-store and order-id rules", () => {
  const storeA = parseEntityId(
    "vendor",
    "20000000-0000-4000-8000-000000000001",
  );
  const storeB = parseEntityId(
    "vendor",
    "20000000-0000-4000-8000-000000000002",
  );

  it("refuses cross-vendor merges by default when bank-only verification is omitted", () => {
    const order = { id: "p1", vendorId: storeA, orderId: "ORD-1" };
    const other = { id: "p2", vendorId: storeB, orderId: null };
    expect(checkPurchaseMergeSet([order, other], order)).toEqual([
      { kind: "cross-vendor", offendingIds: ["p2"] },
    ]);
  });

  it("allows cross-store merge when the keeper is the order side and every cross-store donor is verified bank-only", () => {
    const order = {
      id: "p1",
      vendorId: storeA,
      orderId: "ORD-1",
      verifiedBankOnly: false,
    };
    const bank1 = {
      id: "p2",
      vendorId: storeB,
      orderId: null,
      verifiedBankOnly: true,
    };
    const bank2 = {
      id: "p3",
      vendorId: storeB,
      orderId: null,
      verifiedBankOnly: true,
    };
    expect(checkPurchaseMergeSet([order, bank1, bank2], order)).toEqual([]);
  });

  it("refuses cross-store merge when the keeper is bank-only so the order's store is not lost", () => {
    const bank = {
      id: "p1",
      vendorId: storeB,
      orderId: null,
      verifiedBankOnly: true,
    };
    const order = {
      id: "p2",
      vendorId: storeA,
      orderId: "ORD-1",
      verifiedBankOnly: false,
    };
    expect(checkPurchaseMergeSet([bank, order], bank)).toEqual([
      {
        kind: "cross-vendor",
        offendingIds: ["p2"],
        reasons: [
          "Keep the order Purchase so its store is preserved, and merge the bank-only charge into it.",
        ],
      },
    ]);
  });

  it("refuses cross-store merge when both sides are bank-only charges", () => {
    const bankA = {
      id: "p1",
      vendorId: storeA,
      orderId: null,
      verifiedBankOnly: true,
    };
    const bankB = {
      id: "p2",
      vendorId: storeB,
      orderId: null,
      verifiedBankOnly: true,
    };
    expect(checkPurchaseMergeSet([bankA, bankB], bankA)).toEqual([
      {
        kind: "cross-vendor",
        offendingIds: ["p2"],
        reasons: [
          "Cannot merge two bank-only charges across different stores; one side must be an order Purchase.",
        ],
      },
    ]);
  });

  it("refuses two different real order numbers both within one store and across stores", () => {
    const orderA = {
      id: "p1",
      vendorId: storeA,
      orderId: "ORD-100",
      verifiedBankOnly: false,
    };
    const orderB = {
      id: "p2",
      vendorId: storeB,
      orderId: "ORD-200",
      verifiedBankOnly: false,
      bankOnlyRefusalReason: "PR-2 has an order number (ORD-200).",
    };
    const violations = checkPurchaseMergeSet([orderA, orderB], orderA);
    expect(violations[0]).toEqual({
      kind: "order-collision",
      offendingIds: ["p1", "p2"],
      orderIds: ["ORD-100", "ORD-200"],
    });
    expect(violations[1]).toEqual({
      kind: "cross-vendor",
      offendingIds: ["p2"],
      reasons: ["PR-2 has an order number (ORD-200)."],
    });
  });

  it("surfaces the bank-only refusal reason when a cross-store donor fails verification", () => {
    const order = {
      id: "p1",
      vendorId: storeA,
      orderId: "ORD-100",
      verifiedBankOnly: false,
    };
    const edited = {
      id: "p2",
      vendorId: storeB,
      orderId: null,
      verifiedBankOnly: false,
      bankOnlyRefusalReason:
        "PR-2 has edited or non-placeholder spending and cannot be retired automatically.",
    };
    expect(checkPurchaseMergeSet([order, edited], order)).toEqual([
      {
        kind: "cross-vendor",
        offendingIds: ["p2"],
        reasons: [
          "PR-2 has edited or non-placeholder spending and cannot be retired automatically.",
        ],
      },
    ]);
  });

  it("refuses a cross-store merge when the keeper fails positive order proof", () => {
    const emptyKeeper = {
      id: "p1",
      vendorId: storeA,
      orderId: "ORD-100",
      verifiedBankOnly: false,
      keeperOrderRefusalReason: "PR-1 has no recorded order spending yet.",
    };
    const bankOnly = {
      id: "p2",
      vendorId: storeB,
      orderId: null,
      verifiedBankOnly: true,
    };
    expect(checkPurchaseMergeSet([emptyKeeper, bankOnly], emptyKeeper)).toEqual(
      [
        {
          kind: "cross-vendor",
          offendingIds: ["p1"],
          reasons: ["PR-1 has no recorded order spending yet."],
        },
      ],
    );
  });
});
