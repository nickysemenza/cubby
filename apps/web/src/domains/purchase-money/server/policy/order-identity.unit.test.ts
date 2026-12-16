import { parseEntityId } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import { explicitReceiptTarget, resolvePurchaseOwner } from "./order-identity";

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
