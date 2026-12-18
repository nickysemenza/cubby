import { parseEntityId } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import {
  mailHasReversal,
  mailLifecycleEvent,
} from "../service/mail-import-rule";
import { evaluateWholeOrderCancellationMailProof } from "./mail-cancellation-proof";

const VENDOR_A = parseEntityId(
  "vendor",
  "00000000-0000-4000-8000-000000000001",
);
const VENDOR_B = parseEntityId(
  "vendor",
  "00000000-0000-4000-8000-000000000002",
);
const PARTY_A = parseEntityId(
  "ledgerParty",
  "00000000-0000-4000-8000-000000000011",
);
const PARTY_B = parseEntityId(
  "ledgerParty",
  "00000000-0000-4000-8000-000000000012",
);

const validInput = () => ({
  targetCount: 1,
  targetOrderId: "SYN-1001",
  targetVendorId: VENDOR_A,
  targetAccountPartyId: PARTY_A,
  orderKeys: ["SYN-1001"],
  provenVendorId: VENDOR_A,
  provenPurchaserPartyId: PARTY_A,
  subject: "Order SYN-1001 cancelled",
  text: "Your order SYN-1001 has been cancelled. You will not be charged.",
});

describe("evaluateWholeOrderCancellationMailProof", () => {
  it("proves whole-order cancellation when order ID, vendor, purchaser, and scope all align", () => {
    expect(evaluateWholeOrderCancellationMailProof(validInput())).toEqual({
      proved: true,
      normalizedOrderId: "SYN-1001",
      purchaserPartyId: PARTY_A,
    });
  });

  it("accepts cancellation confirmation wording with case/punctuation differences in order ID", () => {
    expect(
      evaluateWholeOrderCancellationMailProof({
        ...validInput(),
        targetOrderId: "syn-1001",
        orderKeys: ["SYN-1001"],
        subject: "Order cancellation confirmation",
        text: "Cancellation of your order #SYN-1001 is complete.",
      }),
    ).toEqual({
      proved: true,
      normalizedOrderId: "SYN-1001",
      purchaserPartyId: PARTY_A,
    });
  });

  it.each([
    [
      "partial cancellation header",
      "Partial cancellation for order SYN-1001",
      "Your order SYN-1001 was partially cancelled.",
    ],
    [
      "remaining items still ship",
      "Update on order SYN-1001",
      "We cancelled an item from your order SYN-1001. Remaining items will still ship.",
    ],
    [
      "subset item count",
      "Order SYN-1001 update",
      "1 of 2 items cancelled for order SYN-1001.",
    ],
    [
      "named item from order",
      "Order SYN-1001 item cancellation",
      "Workshop kit from your order SYN-1001 has been cancelled.",
    ],
  ])(
    "refuses partial cancellation as scope=partial (%s)",
    (_label, subject, text) => {
      expect(
        evaluateWholeOrderCancellationMailProof({
          ...validInput(),
          subject,
          text,
        }),
      ).toMatchObject({ proved: false, scope: "partial" });
    },
  );

  it.each([
    [
      "request received only",
      "Cancellation request received for order SYN-1001",
      "We received your cancellation request for order SYN-1001 and will follow up.",
    ],
    [
      "order cancellation failed",
      "Order cancellation failed",
      "Order SYN-1001 could not be processed for cancellation.",
    ],
    [
      "order cancellation request",
      "Order cancellation request",
      "Regarding order SYN-1001.",
    ],
    [
      "bare order cancellation without confirmation",
      "Order cancellation",
      "Order SYN-1001.",
    ],
    [
      "unable to cancel",
      "Unable to cancel order SYN-1001",
      "It is too late to cancel your order SYN-1001.",
    ],
    [
      "no cancellation statement",
      "Order SYN-1001 update",
      "Thanks for contacting support about order SYN-1001.",
    ],
  ])(
    "refuses non-completed cancellation wording (%s)",
    (_label, subject, text) => {
      expect(
        evaluateWholeOrderCancellationMailProof({
          ...validInput(),
          subject,
          text,
        }),
      ).toMatchObject({ proved: false, scope: "unproved" });
    },
  );

  it("refuses 'cancelled in part', multi-order plural notices, and truncated bodies", () => {
    expect(
      evaluateWholeOrderCancellationMailProof({
        ...validInput(),
        subject: "Your order SYN-1001 was cancelled in part",
        text: "Your order SYN-1001 was cancelled in part.",
      }),
    ).toMatchObject({ proved: false, scope: "partial" });

    expect(
      evaluateWholeOrderCancellationMailProof({
        ...validInput(),
        subject: "Your orders have been cancelled",
        text: "Your orders SYN-1001 have been cancelled.",
      }),
    ).toMatchObject({ proved: false, scope: "unproved" });

    expect(
      evaluateWholeOrderCancellationMailProof({
        ...validInput(),
        subject: "Order SYN-1001 cancelled",
        text: "Your order SYN-1001 has been cancelled. Also see order SYN-1002.",
      }),
    ).toMatchObject({ proved: false, scope: "unproved" });

    expect(
      evaluateWholeOrderCancellationMailProof({
        ...validInput(),
        subject: "Order SYN-1001 update",
        text: "We haven't cancelled your order SYN-1001.",
      }),
    ).toMatchObject({ proved: false, scope: "unproved" });

    expect(
      evaluateWholeOrderCancellationMailProof({
        ...validInput(),
        subject: "Order SYN-1001 policy",
        text: "If your order SYN-1001 is cancelled, you will receive an email.",
      }),
    ).toMatchObject({ proved: false, scope: "unproved" });

    expect(
      evaluateWholeOrderCancellationMailProof({
        ...validInput(),
        subject: "Order SYN-1001 update",
        text: "One item in order SYN-1001 was cancelled.",
      }),
    ).toMatchObject({ proved: false, scope: "partial" });

    expect(
      evaluateWholeOrderCancellationMailProof({
        ...validInput(),
        subject: "Order SYN-1001 update",
        text: "We did not confirm that your order SYN-1001 was cancelled.",
      }),
    ).toMatchObject({ proved: false, scope: "unproved" });

    expect(
      evaluateWholeOrderCancellationMailProof({
        ...validInput(),
        subject: "Order SYN-1001 policy",
        text: "Your order SYN-1001 is cancelled if your payment fails.",
      }),
    ).toMatchObject({ proved: false, scope: "unproved" });

    expect(
      evaluateWholeOrderCancellationMailProof({
        ...validInput(),
        subject: "Order SYN-1001 update",
        text: "We cancelled your order SYN-1001's out-of-stock item.",
      }),
    ).toMatchObject({ proved: false, scope: "partial" });

    expect(
      evaluateWholeOrderCancellationMailProof({
        ...validInput(),
        subject: "Order SYN-1001 cancelled",
        text: "Your order SYN-1001 was cancelled. Orders: SYN-1001 and SYN-1002.",
      }),
    ).toMatchObject({ proved: false, scope: "unproved" });

    expect(
      evaluateWholeOrderCancellationMailProof({
        ...validInput(),
        truncated: true,
      }),
    ).toMatchObject({ proved: false, scope: "unproved" });
  });

  it("refuses multi-target links, ambiguous/missing order IDs, unproven vendors, and unproven purchasers", () => {
    expect(
      evaluateWholeOrderCancellationMailProof({
        ...validInput(),
        targetCount: 2,
      }),
    ).toMatchObject({ proved: false, scope: "unproved" });

    expect(
      evaluateWholeOrderCancellationMailProof({
        ...validInput(),
        orderKeys: ["SYN-1001", "SYN-1002"],
      }),
    ).toMatchObject({ proved: false, scope: "unproved" });

    expect(
      evaluateWholeOrderCancellationMailProof({
        ...validInput(),
        orderKeys: ["SYN-9999"],
      }),
    ).toMatchObject({ proved: false, scope: "unproved" });

    expect(
      evaluateWholeOrderCancellationMailProof({
        ...validInput(),
        provenVendorId: VENDOR_B,
      }),
    ).toMatchObject({ proved: false, scope: "unproved" });

    expect(
      evaluateWholeOrderCancellationMailProof({
        ...validInput(),
        provenPurchaserPartyId: null,
      }),
    ).toMatchObject({ proved: false, scope: "unproved" });

    expect(
      evaluateWholeOrderCancellationMailProof({
        ...validInput(),
        provenPurchaserPartyId: PARTY_B,
      }),
    ).toMatchObject({ proved: false, scope: "unproved" });
  });

  it("preserves the fast-path safeguard excluding cancellation mail from ordinary rules", () => {
    const subject = "Order SYN-1001 cancelled";
    const text = "Your order SYN-1001 has been cancelled.";
    expect(mailLifecycleEvent(subject, text)).toBeNull();
    expect(mailHasReversal(subject, text)).toBe(true);
  });
});
