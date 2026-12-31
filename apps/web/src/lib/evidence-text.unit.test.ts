import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { describe, expect, it } from "vite-plus/test";

import {
  orderCitationError,
  recommendationHeadingForExcerpt,
  recommendationHeadingForTitle,
  recommendationLineError,
} from "./evidence-text";

const baseCandidate = (
  overrides: Partial<ExtractedOrderCandidate> = {},
): ExtractedOrderCandidate => ({
  orderId: "SYN-1001",
  orderedAt: "2026-05-01",
  merchant: "Synthetic Shop",
  currency: "USD",
  printedGrandTotal: 15,
  lines: [
    {
      title: "Cedar Mug",
      amount: 15,
      quantity: 1,
      lineKind: "principal",
    },
  ],
  payments: [],
  sourceReferences: {
    orderId: "Order #SYN-1001",
    orderedAt: "2026-05-01",
    printedGrandTotal: "Order Total $15.00",
    lines: ["Cedar Mug $15.00"],
    payments: [],
  },
  ...overrides,
});

describe("orderCitationError recommendation section guard", () => {
  it.each([
    "You may also like",
    "Recommended for you",
    "Sponsored",
    "Customers also bought",
    "## You might also like:",
    "**Sponsored products**",
  ])("refuses an ad line placed after items under %s", (heading) => {
    const email = [
      "Order #SYN-1001",
      "Date: 2026-05-01",
      "Cedar Mug $15.00",
      "Order Total $15.00",
      "",
      heading,
      "Brass Keychain $12.00",
    ].join("\n");
    const candidate = baseCandidate({
      printedGrandTotal: 15,
      lines: [
        { title: "Cedar Mug", amount: 15, quantity: 1, lineKind: "principal" },
        {
          title: "Brass Keychain",
          amount: 12,
          quantity: 1,
          lineKind: "principal",
        },
      ],
      sourceReferences: {
        orderId: "Order #SYN-1001",
        orderedAt: "2026-05-01",
        printedGrandTotal: "Order Total $15.00",
        lines: ["Cedar Mug $15.00", "Brass Keychain $12.00"],
        payments: [],
      },
    });

    const inlineIssue = orderCitationError(candidate, email, "inline");
    expect(inlineIssue).toMatch(
      /lines\[1\]\.quote appears only in a recommendation or promotional section/u,
    );
    expect(inlineIssue).toMatch(/drop recommended or advertised products/u);
    expect(inlineIssue).not.toContain("Copy one contiguous excerpt");

    const storedIssue = orderCitationError(candidate, email, "stored");
    expect(storedIssue).toMatch(
      /sourceReferences\.lines\[1\] appears only in a recommendation or promotional section/u,
    );
  });

  it("refuses a multi-line ad quote inside a recommendation section", () => {
    const email = [
      "Order #SYN-1001",
      "Date: 2026-05-01",
      "Cedar Mug",
      "$15.00",
      "Order Total $15.00",
      "You may also like",
      "Brass Keychain",
      "$12.00",
    ].join("\n");
    const candidate = baseCandidate({
      lines: [
        { title: "Cedar Mug", amount: 15, quantity: 1, lineKind: "principal" },
        {
          title: "Brass Keychain",
          amount: 12,
          quantity: 1,
          lineKind: "principal",
        },
      ],
      sourceReferences: {
        orderId: "Order #SYN-1001",
        orderedAt: "2026-05-01",
        printedGrandTotal: "Order Total $15.00",
        lines: ["Cedar Mug $15.00", "Brass Keychain $12.00"],
        payments: [],
      },
    });
    expect(orderCitationError(candidate, email, "inline")).toMatch(
      /lines\[1\]\.quote.*You may also like/u,
    );
  });

  it("refuses every ad when a confirmation prints only a total and no items", () => {
    const text = [
      "Thanks for your order",
      "Order number: A-100",
      "Order total",
      "Includes all fees and taxes $12.00",
      "Payment method",
      "Card ending in 0000",
      "Explore more savings",
      "$4.00 2.0 ¢/ea",
      "Synthetic Paper Towels, 10 Rolls",
      "Synthetic Jasmine Rice, 5 lb",
      "Please do not reply to this email.",
    ].join("\n");
    for (const title of [
      "Synthetic Paper Towels, 10 Rolls",
      "Synthetic Jasmine Rice, 5 lb",
    ])
      expect(recommendationHeadingForExcerpt(text, title)).toBe(
        "Explore more savings",
      );
    expect(
      recommendationHeadingForExcerpt(text, "Explore more savings on tea"),
    ).toBeNull();
  });

  it("keeps the same product when it is both bought and recommended", () => {
    const email = [
      "Order #SYN-1001",
      "Date: 2026-05-01",
      "Cedar Mug $15.00",
      "Order Total $15.00",
      "",
      "You may also like",
      "Cedar Mug $15.00",
      "Brass Keychain $12.00",
    ].join("\n");
    expect(orderCitationError(baseCandidate(), email, "inline")).toBeNull();
  });

  it("keeps real items whose product names contain heading-like words", () => {
    const email = [
      "Order #SYN-1001",
      "Date: 2026-05-01",
      "Recommended Daily Planner",
      "$18.00",
      "Sponsored Athlete Running Cap",
      "$22.00",
      "You May Also Like Cookbook $25.00",
      "Customers Also Bought Guide $14.00",
      "Recommendations",
      "Qty: 1",
      "$11.00",
      "Order Total $90.00",
    ].join("\n");
    const candidate = baseCandidate({
      printedGrandTotal: 90,
      lines: [
        {
          title: "Recommended Daily Planner",
          amount: 18,
          quantity: 1,
          lineKind: "principal",
        },
        {
          title: "Sponsored Athlete Running Cap",
          amount: 22,
          quantity: 1,
          lineKind: "principal",
        },
        {
          title: "You May Also Like Cookbook",
          amount: 25,
          quantity: 1,
          lineKind: "principal",
        },
        {
          title: "Customers Also Bought Guide",
          amount: 14,
          quantity: 1,
          lineKind: "principal",
        },
        {
          title: "Recommendations",
          amount: 11,
          quantity: 1,
          lineKind: "principal",
        },
      ],
      sourceReferences: {
        orderId: "Order #SYN-1001",
        orderedAt: "2026-05-01",
        printedGrandTotal: "Order Total $90.00",
        lines: [
          "Recommended Daily Planner $18.00",
          "Sponsored Athlete Running Cap $22.00",
          "You May Also Like Cookbook $25.00",
          "Customers Also Bought Guide $14.00",
          "Recommendations Qty: 1 $11.00",
        ],
        payments: [],
      },
    });
    expect(orderCitationError(candidate, email, "inline")).toBeNull();
  });

  it("handles recommendations placed before the real items", () => {
    const email = [
      "Recommended for you",
      "Brass Keychain $12.00",
      "",
      "Order Summary",
      "Order #SYN-1001",
      "Date: 2026-05-01",
      "Cedar Mug $15.00",
      "Order Total $15.00",
    ].join("\n");

    expect(orderCitationError(baseCandidate(), email, "inline")).toBeNull();

    const withAd = baseCandidate({
      lines: [
        { title: "Cedar Mug", amount: 15, quantity: 1, lineKind: "principal" },
        {
          title: "Brass Keychain",
          amount: 12,
          quantity: 1,
          lineKind: "principal",
        },
      ],
      sourceReferences: {
        orderId: "Order #SYN-1001",
        orderedAt: "2026-05-01",
        printedGrandTotal: "Order Total $15.00",
        lines: ["Cedar Mug $15.00", "Brass Keychain $12.00"],
        payments: [],
      },
    });
    expect(orderCitationError(withAd, email, "inline")).toMatch(
      /lines\[1\]\.quote.*Recommended for you/u,
    );
  });

  it("resets a leading recommendation section on Order # and table headers", () => {
    const byOrderNumber = [
      "Sponsored",
      "Brass Keychain $12.00",
      "Order #SYN-1001",
      "Date: 2026-05-01",
      "Cedar Mug $15.00",
      "Order Total $15.00",
    ].join("\n");
    expect(
      orderCitationError(baseCandidate(), byOrderNumber, "inline"),
    ).toBeNull();

    const byTableHeader = [
      "You may also like",
      "Brass Keychain $12.00",
      "Item | Qty | Price",
      "Cedar Mug $15.00",
      "Order #SYN-1001",
      "Date: 2026-05-01",
      "Order Total $15.00",
    ].join("\n");
    expect(
      orderCitationError(baseCandidate(), byTableHeader, "inline"),
    ).toBeNull();
  });

  it("accepts everything as today when there is no recommendation heading", () => {
    const email = [
      "Order #SYN-1001",
      "Date: 2026-05-01",
      "Cedar Mug $15.00",
      "Order Total $15.00",
    ].join("\n");
    expect(orderCitationError(baseCandidate(), email, "inline")).toBeNull();
  });

  it("accepts as today when section boundaries are unclear (single flat line)", () => {
    const flat =
      "Order #SYN-1001 Date: 2026-05-01 Cedar Mug $15.00 Order Total $15.00 You may also like Brass Keychain $12.00";
    expect(
      recommendationHeadingForExcerpt(flat, "Brass Keychain $12.00"),
    ).toBeNull();
  });

  it("keeps sum-mismatch candidates free of citation errors when lines are real", () => {
    const email = [
      "Order #SYN-1001",
      "Date: 2026-05-01",
      "Cedar Mug $15.00",
      "Order Total $20.00",
    ].join("\n");
    const mismatched = baseCandidate({
      printedGrandTotal: 20,
      sourceReferences: {
        orderId: "Order #SYN-1001",
        orderedAt: "2026-05-01",
        printedGrandTotal: "Order Total $20.00",
        lines: ["Cedar Mug $15.00"],
        payments: [],
      },
    });
    expect(orderCitationError(mismatched, email, "inline")).toBeNull();
  });

  it("does not refuse adjustment lines and does not treat per-item Buy again buttons as headings", () => {
    const email = [
      "Order #SYN-1001",
      "Date: 2026-05-01",
      "Cedar Mug $15.00",
      "Buy it again",
      "Linen Towel $10.00",
      "Buy again",
      "Shipping $5.00",
      "Order Total $30.00",
    ].join("\n");
    const candidate = baseCandidate({
      printedGrandTotal: 30,
      lines: [
        { title: "Cedar Mug", amount: 15, quantity: 1, lineKind: "principal" },
        {
          title: "Linen Towel",
          amount: 10,
          quantity: 1,
          lineKind: "principal",
        },
        { title: "Shipping", amount: 5, quantity: 1, lineKind: "shipping" },
      ],
      sourceReferences: {
        orderId: "Order #SYN-1001",
        orderedAt: "2026-05-01",
        printedGrandTotal: "Order Total $30.00",
        lines: ["Cedar Mug $15.00", "Linen Towel $10.00", "Shipping $5.00"],
        payments: [],
      },
    });
    expect(orderCitationError(candidate, email, "inline")).toBeNull();
  });

  it("supports recommendationLineError with or without sourceReferences", () => {
    const email = [
      "Order #SYN-1001",
      "Cedar Mug $15.00",
      "Order Total $15.00",
      "Customers also bought",
      "Brass Keychain $12.00",
    ].join("\n");
    const withoutRefs = baseCandidate({
      sourceReferences: undefined,
      lines: [
        { title: "Cedar Mug", amount: 15, quantity: 1, lineKind: "principal" },
        {
          title: "Brass Keychain",
          amount: 12,
          quantity: 1,
          lineKind: "principal",
        },
      ],
    });
    expect(recommendationLineError(withoutRefs, email)).toMatch(
      /sourceReferences\.lines\[1\].*Customers also bought/u,
    );
  });

  it("checks independent sources for recommendationHeadingForTitle", () => {
    const pageText = [
      "Order #SYN-1001",
      "Order Total $15.00",
      "You may also like",
      "Cedar Mug $15.00",
      "Brass Keychain $12.00",
    ].join("\n");
    const orderTable = "Cedar Mug $15.00";
    expect(
      recommendationHeadingForTitle([pageText, orderTable], "Cedar Mug"),
    ).toBeNull();
    expect(
      recommendationHeadingForTitle([pageText, orderTable], "Brass Keychain"),
    ).toBe("You may also like");
  });
});
