import { describe, expect, it } from "vite-plus/test";

import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";

import type { PurchaseState } from "../repo/purchase-state";
import {
  addsNothingTo,
  canFirstVisitEnrich,
  printsSameLines,
  savedOrderDoubts,
} from "./order-clip-route";

// Every order, item and amount here is synthetic.
const card = (amount: number | null) => ({
  tender: "card" as const,
  label: "Synthetic card",
  amount,
  cardLastFour: null,
});
const order: BrowserExtractedOrder = {
  orderId: "SYN-1001",
  orderedAt: "2026-01-15",
  merchantName: "Synthetic shop",
  currency: "USD",
  total: 12.5,
  subtotal: 10,
  lines: [
    {
      title: "Synthetic widget",
      quantity: 1,
      unit: null,
      unitPrice: null,
      amount: 10,
      sku: null,
      sourceBlockIds: [],
      productLinkId: null,
      imageId: null,
    },
  ],
  charges: [{ kind: "tax", label: "Tax", amount: 2.5 }],
  payments: [card(12.5)],
  refunds: [],
  tenderNotes: [],
  tender: "single_payment",
  confidence: "high",
  warnings: [],
};
const refund = {
  label: "Refund",
  amount: 5,
  toStoredValue: false,
  reference: null,
  creditedAt: null,
};
const state: PurchaseState = {
  stage: "settled",
  completenessScore: 1,
  openGapCount: 0,
  repairableGapCount: 0,
  openGaps: [],
  itemized: true,
  unlinkedItemCount: 0,
  missingCoverCount: 1,
  hasHeldEvidence: false,
};
const recorded = {
  orderId: "#syn-1001" as string | null,
  totalMinor: 1250n,
  state,
};

it("preserves the recorded count constraint when duplicate lines share a total", () => {
  const line = order.lines[0]!;
  const receipt = { lines: [line, { ...line, quantity: 2 }], charges: [] };
  const recordedLine = {
    title: line.title,
    amount: line.amount,
    lineKind: "principal" as const,
  };
  const rows = [
    { ...recordedLine, quantity: null },
    { ...recordedLine, quantity: 1 },
  ];
  expect(printsSameLines(receipt, rows)).toBe(true);
  expect(
    printsSameLines({ ...receipt, lines: [...receipt.lines].reverse() }, rows),
  ).toBe(true);
});

describe("what holds a verified order", () => {
  const clean = { conservation: null, corroborated: true, open: [] };
  type Facts = Parameters<typeof savedOrderDoubts>[1];

  it("settles only a conserved single payment the ledger corroborates", () => {
    expect(savedOrderDoubts(order, clean)).toEqual([]);
  });

  const paidWith = (label: string) => ({
    payments: [{ ...card(12.5), label, cardLastFour: "4242" }],
  });
  it.each(["Rewards Visa ending in 4242", "Visa Check Card ending in 4242"])(
    "settles the card %j",
    (label) => {
      expect(savedOrderDoubts({ ...order, ...paidWith(label) }, clean)).toEqual(
        [],
      );
    },
  );

  type Case = [string, Partial<BrowserExtractedOrder>, Partial<Facts>, string];
  it.each<Case>([
    ["no matching charge", {}, { corroborated: false }, "uncorroborated"],
    ["no printed payment", { tender: "not_printed" }, {}, "ambiguous_tender"],
    [
      "a split payment",
      { tender: "split_or_stored_value" },
      {},
      "ambiguous_tender",
    ],
    [
      "a gift card note",
      { tenderNotes: ["Gift card applied"] },
      {},
      "ambiguous_tender",
    ],
    [
      "a gift card read as a card",
      paidWith("Gift card ending in 4242"),
      {},
      "ambiguous_tender",
    ],
    ["cash read as a card", paidWith("Cash"), {}, "ambiguous_tender"],
    ["two cards", { payments: [card(6), card(6.5)] }, {}, "ambiguous_tender"],
    ["a refund", { refunds: [refund] }, {}, "refund_present"],
    ["a doubtful reading", { warnings: ["?"] }, {}, "extraction_warnings"],
    ["a sum that is off", {}, { conservation: "sum_mismatch" }, "sum_mismatch"],
    ["no order number", { orderId: null }, {}, "missing_order_number"],
    [
      "a conflict its page prints",
      {},
      { open: ["page_conflict_cue"] },
      "page_conflict_cue",
    ],
  ])("holds %s", (_, read, facts, reason) => {
    expect(
      savedOrderDoubts({ ...order, ...read }, { ...clean, ...facts }),
    ).toContain(reason);
  });
});

describe("a page that adds nothing to its Purchase", () => {
  const unpaid = { ...order, payments: [], tender: "not_printed" as const };
  const adds = (
    over: {
      existing?: Partial<typeof recorded> | null;
      read?: Partial<BrowserExtractedOrder>;
      doubts?: string[];
      holdAnswered?: boolean;
    } = {},
  ) =>
    !addsNothingTo(
      over.existing === null ? null : { ...recorded, ...over.existing },
      { ...unpaid, ...over.read },
      over.doubts ?? ["ambiguous_tender"],
      over.holdAnswered,
    );

  it("leaves nothing to review when only the paid amount is missing", () => {
    expect(adds()).toBe(false);
    expect(adds({ read: { payments: [card(null)] } })).toBe(false);
    expect(adds({ doubts: ["extraction_warnings"] })).toBe(false);
  });

  it("books a clean page, unless its answered hold already covers it", () => {
    expect(adds({ read: order, doubts: [] })).toBe(true);
    expect(adds({ read: order, doubts: [], holdAnswered: true })).toBe(false);
  });

  it.each<[string, Parameters<typeof adds>[0]]>([
    ["a new order", { existing: null }],
    ["a Purchase without a number", { existing: { orderId: null } }],
    ["another number", { existing: { orderId: "SYN-2002" } }],
    ["another total", { existing: { totalMinor: 1300n } }],
    [
      "a Purchase without items",
      { existing: { state: { ...state, itemized: false } } },
    ],
    [
      "held evidence",
      { existing: { state: { ...state, hasHeldEvidence: true } } },
    ],
    [
      "a Purchase in review",
      { existing: { state: { ...state, stage: "needs_review" } } },
    ],
    ["another paid amount", { read: { payments: [card(12)] } }],
    ["a gift card", { read: { tenderNotes: ["Gift card applied"] } }],
    ["a page conflict", { doubts: ["page_conflict_cue"] }],
  ])("still counts %s", (_, over) => {
    expect(adds(over)).toBe(true);
  });
});

describe("a page's lines beside a recorded receipt's", () => {
  const [widget] = order.lines;
  const item = {
    title: "Synthetic widget",
    amount: 10,
    lineKind: "principal",
    quantity: 1 as number | null,
  };
  const charge = (lineKind: string, amount: number) => ({
    title: "Synthetic charge",
    amount,
    lineKind,
  });
  const tax = charge("tax", 2.5);
  type Row = [
    string,
    Partial<Pick<BrowserExtractedOrder, "lines" | "charges">>,
    Parameters<typeof printsSameLines>[1],
  ];

  it.each<Row>([
    ["the same lines", {}, [item, tax]],
    [
      "a title in other case, spacing and punctuation",
      { lines: [{ ...widget!, title: " SYNTHETIC  widget. " }] },
      [item, tax],
    ],
    [
      "no count for one item",
      { lines: [{ ...widget!, quantity: null }] },
      [item, tax],
    ],
    [
      "a count that nobody recorded",
      { lines: [{ ...widget!, quantity: 2 }] },
      [{ ...item, quantity: null }, tax],
    ],
    [
      "a measure that is booked in the title",
      { lines: [{ ...widget!, quantity: 1.5, unit: "lb" }] },
      [{ ...item, title: "Synthetic widget (1.5 lb)", quantity: 1.5 }, tax],
    ],
    [
      "one kind of charge in parts, and one of nothing",
      {
        charges: [
          { kind: "tax", label: "State tax", amount: 2 },
          { kind: "tax", label: "City tax", amount: 0.5 },
          { kind: "shipping", label: "Shipping", amount: 0 },
        ],
      },
      [item, tax],
    ],
  ])("finds %s the same", (_, read, recorded) => {
    expect(printsSameLines({ ...order, ...read }, recorded)).toBe(true);
  });

  it.each<Row>([
    [
      "another count at one price",
      { lines: [{ ...widget!, quantity: 2 }] },
      [item, tax],
    ],
    [
      "shipping instead of tax",
      { charges: [{ kind: "shipping", label: "Shipping", amount: 2.5 }] },
      [item, tax],
    ],
    [
      "a title that goes on",
      { lines: [{ ...widget!, title: "Synthetic widget, refurbished" }] },
      [item, tax],
    ],
    ["another amount", { lines: [{ ...widget!, amount: 9 }] }, [item, tax]],
    ["one item more", { lines: [widget!, widget!] }, [item, tax]],
    ["one item less", {}, [item, item, tax]],
    [
      "two counts that changed places",
      {
        lines: [{ ...widget!, title: "Synthetic gear", quantity: 2 }, widget!],
      },
      [{ ...item, title: "Synthetic gear" }, { ...item, quantity: 2 }, tax],
    ],
  ])("finds %s different", (_, read, recorded) => {
    expect(printsSameLines({ ...order, ...read }, recorded)).toBe(false);
  });
});

describe("a first unattended visit to an itemized order", () => {
  type Visit = Parameters<typeof canFirstVisitEnrich>[0];
  const visit = (over: Partial<Visit> = {}) =>
    canFirstVisitEnrich({
      authority: "passive",
      recordedFingerprint: null,
      existing: recorded,
      extracted: order,
      doubts: [],
      conservation: null,
      hasEnrichmentData: true,
      ...over,
    });

  it("only enriches a page with the recorded money", () => {
    expect(visit()).toBe(true);
    // A digest from before v3 is as good as none.
    expect(visit({ recordedFingerprint: "legacy-unprefixed-hash" })).toBe(true);
    expect(
      visit({
        extracted: { ...order, payments: [], tender: "not_printed" },
      }),
    ).toBe(true);
  });

  it.each<[string, Partial<Visit>]>([
    ["the member's own save", { authority: "member" }],
    ["a later visit", { recordedFingerprint: "v3:synthetic" }],
    ["a new order", { existing: null }],
    [
      "a complete Purchase",
      { existing: { ...recorded, state: { ...state, missingCoverCount: 0 } } },
    ],
    [
      "held evidence",
      { existing: { ...recorded, state: { ...state, hasHeldEvidence: true } } },
    ],
    ["another total", { existing: { ...recorded, totalMinor: 9999n } }],
    ["an open doubt", { doubts: ["page_conflict_cue"] }],
    ["a sum that is off", { conservation: "sum_mismatch" }],
    ["a refund", { extracted: { ...order, refunds: [refund] } }],
    [
      "two payments",
      { extracted: { ...order, payments: [card(6), card(6.5)] } },
    ],
    ["no link or photo", { hasEnrichmentData: false }],
  ])("books %s in full", (_, over) => {
    expect(visit(over)).toBe(false);
  });
});
