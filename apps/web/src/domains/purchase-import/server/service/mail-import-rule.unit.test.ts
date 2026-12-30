/**
 * Covers reversal and attachment safeguards, protected member decisions,
 * unrelated classifications, and carrier notice parsing and routing.
 */
import { testEntityId, testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  EXPECTED_LABEL,
  labelledDay,
} from "../repo/gmail/carrier-email-parsers";
import { extractMailKeys } from "../repo/mail-rule-evidence";
import {
  carrierNoticePacket,
  carrierNotices,
  decideMailByRule,
  mailLifecycleEvent,
  type MailRuleEvidence,
} from "./mail-import-rule";

const vendorId = testEntityId("vendor", "rule-shop");
const purchaseId = testShortcode("purchase", "rule-order");

const candidate = {
  purchaseId,
  vendorId,
  ownAccount: true,
  importedSource: true,
};

const newsletter = {
  subject: "Synthetic garden newsletter",
  text: "Seasonal planting tips.",
  candidates: [],
  senderVendorId: null,
} satisfies Partial<MailRuleEvidence>;

const evidence = (
  overrides: Partial<MailRuleEvidence> = {},
): MailRuleEvidence => ({
  subject: "Your order SYN-1001 has shipped",
  text: "Order #SYN-1001 is on its way. Track your package.",
  classification: "related",
  classificationStage: "decision",
  memberSelected: false,
  senderVendorId: vendorId,
  retainedAttachments: 0,
  candidates: [candidate],
  ...overrides,
});

describe("mail import rule", () => {
  it.each([
    ["Your order SYN-1001 has shipped", "shipped"],
    ["Delivered: your Synthetic Shop order SYN-1001", "delivered"],
    ["Order confirmation SYN-1001", "confirmation"],
  ] as const)("reads %j as %s", (subject, event) => {
    expect(mailLifecycleEvent(subject, "")).toBe(event);
  });

  it.each([
    "Your refund for order SYN-1001 has been processed",
    "Your return of SYN-1001 was delivered",
    "Order SYN-1001 cancelled",
    "Shipped and delivered: SYN-1001",
  ])("never reads %j as a rule-settled lifecycle notice", (subject) => {
    expect(mailLifecycleEvent(subject, "")).toBeNull();
  });

  it("refuses a shipped subject whose body reports a reversal", () => {
    expect(
      mailLifecycleEvent(
        "Your order SYN-1001 has shipped",
        "One item in this order was cancelled and refunded.",
      ),
    ).toBeNull();
    expect(
      mailLifecycleEvent(
        "Your order SYN-1001 has shipped",
        "Returns are free within 30 days. Non-refundable items are marked.",
      ),
    ).toBe("shipped");
  });

  it("leaves an active-voice item cancellation to the coordinator", () => {
    expect(
      decideMailByRule(
        evidence({
          text: "Order #SYN-1001 shipped. We cancelled the unavailable item.",
        }),
      ),
    ).toEqual({
      kind: "coordinator",
      reason: "A reversal or lifecycle exception needs a decision.",
    });
  });

  // The claim and the writer compare these keys: a tracking number read as an
  // order number (or the reverse) links the wrong Purchase.
  it("keeps normalized order numbers and carrier tracking apart, not amounts or phrases", () => {
    const keys = extractMailKeys({
      subject: "Your order #syn-1001 has shipped",
      text: "Order number: 112-3344556-7788990. Order total $24.00. Tracking number: 1Z999AA10123456784. USPS 9400 1000 0000 0000 0000 00",
      links: [
        "https://www.fedex.com/fedextrack/?trknbr=123456789012",
        "https://example.test/track?tracking_number=SYNTRACK0042",
      ],
    });
    expect(keys.orderKeys).toEqual(
      expect.arrayContaining(["SYN-1001", "112-3344556-7788990"]),
    );
    expect(keys.trackingKeys).toEqual(
      expect.arrayContaining([
        { carrier: "UPS", number: "1Z999AA10123456784" },
        { carrier: "USPS", number: "9400100000000000000000" },
        { carrier: "FedEx", number: "123456789012" },
        { carrier: null, number: "SYNTRACK0042" },
      ]),
    );
    expect(keys.orderKeys).not.toContain("1Z999AA10123456784");
    // OnTrac's tracking number is never an order key.
    const ontrac = extractMailKeys({
      subject: "Your package was delivered",
      text: "Tracking Number: D10000000000042",
      links: [],
    });
    expect(ontrac.trackingKeys).toEqual([
      { carrier: "OnTrac", number: "D10000000000042" },
    ]);
    expect(ontrac.orderKeys).not.toContain("D10000000000042");
    expect(
      extractMailKeys({
        subject: null,
        text: "Order #SYN-1001 shipped. Tracking number: YWE00000000000001",
        links: [],
      }),
    ).toEqual({
      orderKeys: ["SYN-1001"],
      trackingKeys: [{ carrier: "Yanwen", number: "YWE00000000000001" }],
    });
    expect(
      extractMailKeys({
        subject: "Synthetic newsletter",
        text: "Save $24.00 today",
        links: [],
      }),
    ).toEqual({ orderKeys: [], trackingKeys: [] });
  });

  it.each([
    ["Reservation SYN-T12-ADD-TO-CALENDAR", []],
    ["Reservation SYN-T12-VIEW-RECEIPT", []],
    ["Reservation SYN-T12-VIEW-YOUR-ORDER", []],
    ["Reservation SYN-T12-TRACK-YOUR-PACKAGE", []],
    ["Reservation SYN-T12-VIEW-TICKETS", []],
    ["Reservation SYN-T12-VIEW-ITINERARY", []],
    ["Reservation SYN-T12-VIEW-ORDER-DETAILS", []],
    ["Order 40217-VIEW-WEST", ["40217-VIEW-WEST"]],
    ["Order 40217-US-WEST", ["40217-US-WEST"]],
    ["Order GIFT-SHOP-40217", ["GIFT-SHOP-40217"]],
    ["Order 40217-RETURN", ["40217-RETURN"]],
  ])("reads no order number from a button's code: %s", (text, orderKeys) => {
    expect(
      extractMailKeys({ subject: null, text, links: [] }).orderKeys,
    ).toEqual(orderKeys);
  });

  it("leaves an imported order's lifecycle notice for package extraction", () => {
    expect(
      decideMailByRule(
        evidence({ subject: "Your order SYN-1001 has shipped" }),
      ),
    ).toMatchObject({ kind: "coordinator" });
  });

  it.each<[string, Partial<MailRuleEvidence>]>([
    [
      "an unrelated Email with retained attachment bytes",
      {
        ...newsletter,
        classification: "unrelated",
        classificationStage: "decision",
        retainedAttachments: 1,
      },
    ],
  ])("hands the coordinator %s", (_case, overrides) => {
    expect(decideMailByRule(evidence(overrides)).kind).toBe("coordinator");
  });

  it("routes an unrelated-classified refund to the reversal decision", () => {
    expect(
      decideMailByRule(
        evidence({
          ...newsletter,
          text: "We refunded the unavailable item.",
          classification: "unrelated",
          classificationStage: "decision",
        }),
      ),
    ).toEqual({
      kind: "coordinator",
      reason: "A reversal or lifecycle exception needs a decision.",
    });
  });

  it("leaves a known Vendor's unrelated-classified Email to the coordinator", () => {
    expect(
      decideMailByRule(
        evidence({
          ...newsletter,
          senderVendorId: vendorId,
          classification: "unrelated",
          classificationStage: "model",
        }),
      ),
    ).toMatchObject({ kind: "coordinator" });
  });

  it("resolves a confident unrelated classification unrelated", () => {
    expect(
      decideMailByRule(
        evidence({
          ...newsletter,
          classification: "unrelated",
          classificationStage: "decision",
        }),
      ),
    ).toMatchObject({ kind: "unrelated" });
  });

  it.each<[string, Partial<MailRuleEvidence>]>([
    [
      "an abstaining classifier",
      {
        ...newsletter,
        classification: "uncertain",
        classificationStage: "model",
      },
    ],
    [
      "an unrelated classification of a matching lifecycle notice",
      { classification: "unrelated", classificationStage: "decision" },
    ],
    [
      "a member's own selection",
      {
        ...newsletter,
        classification: "unrelated",
        classificationStage: "decision",
        memberSelected: true,
      },
    ],
  ])("hands the coordinator %s", (_case, overrides) => {
    expect(decideMailByRule(evidence(overrides)).kind).toBe("coordinator");
  });
});

describe("carrierNotices", () => {
  const notice = (sender: string, subject: string, text = subject) =>
    carrierNotices({
      sender,
      subject,
      text,
      notificationDay: "2026-03-20",
    })[0] ?? null;
  const usps = "USPS <auto-reply@usps.com>";
  const fedex = "FedEx Tracking <TrackingUpdates@fedex.com>";
  const number = "9400111111111111111111";

  it("keeps a USPS forecast as a delivery estimate on its stated day", () => {
    expect(
      notice(
        usps,
        `USPS® Expected Delivery on Friday, March 27, 2026 arriving by 9:00pm ${number}`,
      ),
    ).toMatchObject({
      carrierName: "USPS",
      trackingNumber: number,
      kind: "delivered",
      day: "2026-03-27",
      timeBasis: "estimate",
    });
  });

  it("keeps a FedEx in-transit notice's printed delivery day as its ETA", () => {
    const subject = "Your shipment is on the way 100000000001";
    const [only, ...rest] = carrierNotices({
      sender: fedex,
      subject,
      text: `Tracking number 100000000001\nScheduled delivery: Friday, March 27, 2026`,
      notificationDay: "2026-03-20",
    });
    expect(rest).toEqual([]);
    expect(only).toMatchObject({
      carrierName: "FedEx",
      trackingNumber: "100000000001",
      kind: "in_transit",
      day: "2026-03-20",
      timeBasis: "notification_received",
      expectedDay: "2026-03-27",
    });
    expect(carrierNoticePacket(only!).observations).toEqual([
      expect.objectContaining({
        kind: "in_transit",
        timeBasis: "notification_received",
        time: { kind: "date", value: "2026-03-20" },
      }),
      expect.objectContaining({
        sourceEventKey: "estimate:2026-03-27",
        kind: "delivered",
        timeBasis: "estimate",
        time: { kind: "date", value: "2026-03-27" },
      }),
    ]);
  });

  it("reads a FedEx scheduled-for-tomorrow notice as a delivery estimate", () => {
    expect(
      notice(
        fedex,
        "Your shipment is scheduled for delivery tomorrow 100000000001",
        "Your package 100000000001 is scheduled for delivery tomorrow.",
      ),
    ).toMatchObject({
      kind: "delivered",
      day: "2026-03-21",
      timeBasis: "estimate",
      expectedDay: null,
    });
    expect(
      notice(
        fedex,
        "Your shipment is scheduled for delivery tomorrow 100000000001",
        "Tracking 100000000001\nScheduled delivery: Saturday, March 21, 2026",
      ),
    ).toMatchObject({
      kind: "delivered",
      day: "2026-03-21",
      timeBasis: "estimate",
    });
  });

  it.each([
    [
      "a lookalike domain",
      "FedEx <ship@notfedex.com>",
      "Your shipment is on the way 100000000001",
    ],
    [
      "an impossible date",
      usps,
      `USPS® Expected Delivery on Friday, March 32, 2026 arriving by 9:00pm ${number}`,
    ],
  ])("leaves %s to the coordinator", (_name, sender, subject) => {
    expect(notice(sender, subject)).toBeNull();
  });

  it("needs the body to repeat the tracking number", () => {
    expect(
      notice(
        fedex,
        "Your shipment is on the way 100000000001",
        "No number here",
      ),
    ).toBeNull();
  });
});

describe("USPS Informed Delivery digests", () => {
  const sender =
    "USPS Informed Delivery <USPSInformeddelivery@email.informeddelivery.usps.com>";
  const today = "9400111111111111111101";
  const soon = "9400111111111111111102";
  const awaiting = "9400111111111111111103";
  const outbound = "9400111111111111111104";
  const digest = (text: string) =>
    carrierNotices({
      sender,
      subject: "Your Daily Digest",
      text,
      notificationDay: "2026-03-20",
    });

  it("reads older postal digests without counting outbound parcels", () => {
    const notices = carrierNotices({
      sender: "USPSInformeddelivery@usps.gov",
      subject: "Informed Delivery Daily Digest",
      text: ["PACKAGES", "Expected Today", today, "Outbound", outbound].join(
        "\n",
      ),
      notificationDay: "2026-03-20",
    });
    expect(notices.map((notice) => notice.trackingNumber)).toEqual([today]);
  });

  it("settles every package of a multi-package digest by its section", () => {
    const notices = digest(
      [
        "YOUR MAIL",
        "Expected Today: 2 mailpieces",
        "PACKAGES",
        "Expected Today",
        `From: Synthetic Shop ${today}`,
        "Expected 1-2 Days",
        `From: Synthetic Outfitter ${soon}`,
        "Awaiting From Sender",
        `From: Synthetic Market ${awaiting}`,
        "Outbound",
        `To: Synthetic Friend ${outbound}`,
      ].join("\n"),
    );
    expect(notices).toEqual([
      expect.objectContaining({
        trackingNumber: today,
        kind: "delivered",
        timeBasis: "estimate",
        day: "2026-03-20",
        rawStatus: "USPS Informed Delivery: Expected Today",
      }),
      expect.objectContaining({
        trackingNumber: soon,
        kind: "in_transit",
        timeBasis: "notification_received",
        rawStatus: "USPS Informed Delivery: Expected 1-2 Days",
      }),
      expect.objectContaining({
        trackingNumber: awaiting,
        kind: "label_created",
        rawStatus: "USPS Informed Delivery: Awaiting From Sender",
      }),
    ]);
  });

  it("states nothing for a letter-only digest", () => {
    expect(
      digest("YOUR MAIL\nExpected Today: 3 mailpieces\nScanned letters below."),
    ).toEqual([]);
  });

  it("reads auto-reply@tracking.usps.com as the USPS feed", () => {
    expect(
      carrierNotices({
        sender: "USPS <auto-reply@tracking.usps.com>",
        subject: "USPS Tracking update",
        text: `Your item ${today} is in transit to the next facility.`,
        notificationDay: "2026-03-20",
      }),
    ).toEqual([
      expect.objectContaining({
        carrierName: "USPS",
        trackingNumber: today,
        kind: "in_transit",
      }),
    ]);
  });

  it("reads an Arrives day as the expected delivery", () => {
    expect(labelledDay("Arrives Dec 11", EXPECTED_LABEL, "2026-12-08")).toBe(
      "2026-12-11",
    );
    expect(
      labelledDay("Arriving on Friday, Dec 11", EXPECTED_LABEL, "2026-12-08"),
    ).toBe("2026-12-11");
  });

  it("reads real months and days only, and next year's January", () => {
    const day = (text: string, received = "2026-12-08") =>
      labelledDay(`Arrives ${text}`, EXPECTED_LABEL, received);
    expect(day("Jan 4")).toBe("2027-01-04");
    expect(day("Sept 9, 2026")).toBe("2026-09-09");
    expect(day("12/9/26")).toBe("2026-12-09");
    expect(day("Marble 5")).toBeNull();
    expect(day("Feb 30, 2026")).toBeNull();
    expect(day("Feb 29", "2024-12-08")).toBeNull();
  });
});
