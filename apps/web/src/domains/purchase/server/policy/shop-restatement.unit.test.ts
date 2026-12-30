/** Synthetic bookings covering PAIR and SPLIT Shop restatement planning. */
import type {
  ExpenseId,
  OutingId,
  ProductId,
  ProjectId,
  SpendingCategoryId,
} from "@cubby/schemas/identifiers";
import type { Trade } from "@cubby/schemas/task-fields";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vite-plus/test";

import {
  planShopRestatement,
  type ShopRestatementCopyExtras,
} from "~/domains/purchase/server/policy/shop-restatement";
import type { Booking } from "~/domains/purchase/server/repo/booking-fold";
import {
  receiptLineBlocker,
  type BookingLine,
} from "~/domains/purchase/server/repo/booking-fold-lines";

const expId = (tag: string) => tag as ExpenseId;
const prodId = (tag: string) => tag as ProductId;
const projId = (tag: string) => tag as ProjectId;
const catId = (tag: string) => tag as SpendingCategoryId;
const outingId = (tag: string) => tag as OutingId;

const line = (
  id: string,
  cost: bigint | null,
  overrides: Partial<BookingLine> = {},
): BookingLine =>
  fromPartial<BookingLine>({
    id: expId(id),
    shortcode: `EXP-${id}`,
    name: `Synthetic item ${id}`,
    cost,
    date: "2026-09-01",
    costType: "materials",
    lineKind: "principal",
    lineBasis: "item_line",
    economicRole: "vendor",
    future: false,
    productId: null,
    productQuantity: null,
    projectId: null,
    trade: null,
    spendingCategoryId: null,
    bookingTransactionCode: null,
    notes: null,
    url: null,
    fallback: { projectId: null, trade: null, spendingCategoryId: null },
    shares: [],
    decisions: [],
    retirementBlockers: [],
    ...overrides,
  });

const booking = (
  overrides: Partial<Omit<Booking, "id">> & { id?: string },
): Booking =>
  fromPartial<Booking>({
    id: "purchase-paid",
    shortcode: "PUR-PAID",
    statedTotal: null,
    itemizationExpectation: null,
    spendingCategoryId: null,
    purchaserOverrideId: null,
    defaultProjectId: null,
    defaultOutingId: null,
    defaultTrade: null,
    date: "2026-09-01",
    sourceCurrency: null,
    sourceStatedTotalMinor: null,
    fxStatus: null,
    fxRate: null,
    fxRateDate: null,
    pointsAccountId: null,
    pointsUsed: null,
    lifecycleDisposition: "active",
    lines: [],
    allocations: [],
    hasDrift: false,
    dates: ["2026-09-01"],
    parties: [],
    ...overrides,
  });

const extras = (
  overrides: Partial<ShopRestatementCopyExtras> = {},
): ShopRestatementCopyExtras => ({
  vendorAccountConflict: false,
  hasAttachmentsOnCopy: false,
  hasInventoryOnCopy: false,
  hasUtilityBillsOnCopy: false,
  hasEntityLinksOnCopy: false,
  hasExceptionsOnCopy: false,
  inventoryExpenseIds: new Set(),
  offsetExpenseIds: new Set(),
  exceptionExpenseIds: new Set(),
  lineOutings: new Map(),
  effectiveTrades: new Map(),
  shopOrderTotal: null,
  ...overrides,
});

describe("planShopRestatement — PAIR", () => {
  it("pairs n=1 directly, retires Shop's adjustment, and fills blanks only", () => {
    const paid = booking({
      id: "pur-paid",
      shortcode: "PUR-PAID",
      statedTotal: null,
      defaultTrade: "electrical",
      allocations: [{ transactionId: "FTX-0001", amountMinor: 1500n }],
      lines: [
        line("p1", 1500n, {
          name: "Synthetic paid line",
          notes: "Keep my note",
          trade: null,
          fallback: {
            projectId: projId("proj-1"),
            trade: "electrical",
            spendingCategoryId: catId("cat-1"),
          },
        }),
      ],
    });
    const copy = booking({
      id: "pur-copy",
      shortcode: "PUR-COPY",
      statedTotal: 1500n,
      lines: [
        line("c1", 1200n, {
          name: "Synthetic Shop item",
          trade: "other",
          productId: prodId("prod-shop"),
          productQuantity: 2,
          productQuantityUnit: "pack",
          url: "https://shop.example/p/1",
          retirementBlockers: [receiptLineBlocker],
        }),
        line("c2", 300n, {
          name: "Other adjustment",
          lineKind: "other_adjustment",
          trade: null,
          retirementBlockers: [receiptLineBlocker],
        }),
      ],
    });

    const plan = planShopRestatement(
      paid,
      copy,
      extras({ shopOrderTotal: 1500n }),
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok || plan.mode !== "pair") return;
    expect(plan.totalMinor).toBe(1500n);
    expect(plan.pairs).toHaveLength(1);
    expect(plan.pairs[0]!.paid.id).toBe(expId("p1"));
    expect(plan.pairs[0]!.copy.id).toBe(expId("c1"));
    expect(plan.pairs[0]!.carry.values).toEqual({
      productId: prodId("prod-shop"),
      productQuantity: 2,
      productQuantityUnit: "pack",
      url: "https://shop.example/p/1",
    });
    expect(plan.unmatchedRetiredCopyLines.map((l) => l.id)).toEqual([
      expId("c2"),
    ]);
  });

  it("pairs n=3 with a zero line and a negative adjustment while keeping paid lines intact", () => {
    const paid = booking({
      defaultTrade: "plumbing",
      lines: [
        line("p1", 1400n, {
          name: "Paid alpha",
          trade: null,
          fallback: {
            projectId: null,
            trade: "plumbing",
            spendingCategoryId: null,
          },
        }),
        line("p2", 0n, {
          name: "Paid freebie",
          trade: null,
          fallback: {
            projectId: null,
            trade: "plumbing",
            spendingCategoryId: null,
          },
        }),
        line("p3", 100n, {
          name: "Paid gamma",
          trade: null,
          fallback: {
            projectId: null,
            trade: "plumbing",
            spendingCategoryId: null,
          },
        }),
      ],
    });
    const copy = booking({
      id: "pur-copy",
      shortcode: "PUR-COPY",
      statedTotal: 1500n,
      lines: [
        line("c3", 120n, {
          name: "Shop gamma",
          trade: "other",
          productId: prodId("prod-g"),
          productQuantity: 1,
        }),
        line("c1", 1680n, {
          name: "Shop alpha",
          trade: "other",
          productId: prodId("prod-a"),
          productQuantity: 1,
        }),
        line("c2", 0n, {
          name: "Shop freebie",
          trade: "other",
          productId: prodId("prod-f"),
          productQuantity: 1,
        }),
        line("c4", -300n, {
          name: "Other adjustment",
          lineKind: "other_adjustment",
          trade: null,
        }),
      ],
    });

    const plan = planShopRestatement(
      paid,
      copy,
      extras({ shopOrderTotal: 1500n }),
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok || plan.mode !== "pair") return;
    expect(
      plan.pairs.map((p) => [p.paid.id, p.copy.id, p.carry.values.productId]),
    ).toEqual([
      [expId("p1"), expId("c1"), prodId("prod-a")],
      [expId("p2"), expId("c2"), prodId("prod-f")],
      [expId("p3"), expId("c3"), prodId("prod-g")],
    ]);
    expect(plan.unmatchedRetiredCopyLines.map((l) => l.id)).toEqual([
      expId("c4"),
    ]);
  });

  it("pairs n=2 with 1-cent proportional rounding", () => {
    // List prices 1000 + 2000 = 3000; $5 discount -> 2500 -> exact shares 833.33 and 1666.67 -> 833 and 1667.
    const paid = booking({
      lines: [line("p1", 833n), line("p2", 1667n)],
    });
    const copy = booking({
      id: "pur-copy",
      shortcode: "PUR-COPY",
      statedTotal: 2500n,
      lines: [
        line("c1", 2000n, { trade: "other", productId: prodId("prod-big") }),
        line("c2", 1000n, { trade: "other", productId: prodId("prod-small") }),
        line("c3", -500n, { lineKind: "other_adjustment", trade: null }),
      ],
    });

    const plan = planShopRestatement(
      paid,
      copy,
      extras({ shopOrderTotal: 2500n }),
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok || plan.mode !== "pair") return;
    expect(plan.pairs.map((p) => [p.paid.id, p.copy.id])).toEqual([
      [expId("p1"), expId("c2")],
      [expId("p2"), expId("c1")],
    ]);
  });

  it("breaks an equal-ratio tie by exact normalized name and refuses when still ambiguous", () => {
    const paidTiedNamed = booking({
      lines: [
        line("p1", 500n, { name: "  Synthetic   Lamp " }),
        line("p2", 500n, { name: "Synthetic Shade" }),
      ],
    });
    const copyTiedNamed = booking({
      id: "pur-copy",
      shortcode: "PUR-COPY",
      statedTotal: 1000n,
      lines: [
        line("c1", 600n, { name: "synthetic shade", trade: "other" }),
        line("c2", 600n, { name: "synthetic lamp", trade: "other" }),
        line("c3", -200n, { lineKind: "other_adjustment" }),
      ],
    });

    const resolved = planShopRestatement(
      paidTiedNamed,
      copyTiedNamed,
      extras(),
    );
    expect(resolved.ok).toBe(true);
    if (!resolved.ok || resolved.mode !== "pair") {
      throw new Error("Expected resolved pair plan");
    }
    expect(resolved.pairs.map((p) => [p.paid.id, p.copy.id])).toEqual([
      [expId("p1"), expId("c2")],
      [expId("p2"), expId("c1")],
    ]);

    const copyAmbiguous = booking({
      id: "pur-copy",
      shortcode: "PUR-COPY",
      statedTotal: 1000n,
      lines: [
        line("c1", 600n, { name: "Shop item one", trade: "other" }),
        line("c2", 600n, { name: "Shop item two", trade: "other" }),
        line("c3", -200n, { lineKind: "other_adjustment" }),
      ],
    });
    const refused = planShopRestatement(paidTiedNamed, copyAmbiguous, extras());
    expect(refused.ok).toBe(false);
  });

  it("refuses a ratio mismatch exceeding one cent", () => {
    // List prices 1000 + 2000 = 3000, paid 2500 -> exact shares 833.33 / 1666.67; 835 / 1665 is > 1c off.
    const paid = booking({
      lines: [line("p1", 835n), line("p2", 1665n)],
    });
    const copy = booking({
      id: "pur-copy",
      shortcode: "PUR-COPY",
      statedTotal: 2500n,
      lines: [
        line("c1", 1000n, { trade: "other" }),
        line("c2", 2000n, { trade: "other" }),
        line("c3", -500n, { lineKind: "other_adjustment" }),
      ],
    });
    const plan = planShopRestatement(paid, copy, extras());
    expect(plan.ok).toBe(false);
  });

  it("respects existing product, none decisions, and vetoes on paid lines", () => {
    const paid = booking({
      lines: [
        line("p1", 1000n, {
          name: "Existing different product",
          productId: prodId("prod-mine"),
          productQuantity: null,
        }),
        line("p2", 2000n, {
          name: "Explicit none product",
          decisions: [
            {
              channel: "assignment",
              field: "productId",
              kind: "none",
              value: null,
              actorKind: "member",
            },
          ],
        }),
        line("p3", 3000n, {
          name: "Vetoed Shop product",
          decisions: [
            {
              channel: "veto",
              field: "productId",
              kind: "veto",
              value: "prod-vetoed",
              actorKind: "member",
            },
          ],
        }),
      ],
    });
    const copy = booking({
      id: "pur-copy",
      shortcode: "PUR-COPY",
      statedTotal: 6000n,
      lines: [
        line("c1", 1000n, {
          productId: prodId("prod-shop-1"),
          productQuantity: 3,
          url: "https://shop.example/1",
          trade: "other",
        }),
        line("c2", 2000n, {
          productId: prodId("prod-shop-2"),
          productQuantity: 2,
          url: "https://shop.example/2",
          trade: "other",
        }),
        line("c3", 3000n, {
          productId: prodId("prod-vetoed"),
          productQuantity: 1,
          url: "https://shop.example/3",
          trade: "other",
        }),
      ],
    });

    const plan = planShopRestatement(paid, copy, extras());
    expect(plan.ok).toBe(true);
    if (!plan.ok || plan.mode !== "pair") return;
    expect(plan.pairs[0]!.carry.values).toEqual({
      url: "https://shop.example/1",
    });
    expect(plan.pairs[1]!.carry.values).toEqual({
      url: "https://shop.example/2",
    });
    expect(plan.pairs[2]!.carry.values).toEqual({
      url: "https://shop.example/3",
    });
  });
});

describe("planShopRestatement — SPLIT", () => {
  it("splits a bundled paid line into 2 or 3 equal-priced Shop items plus an adjustment", () => {
    for (const count of [2, 3] as const) {
      const unit = 600n;
      const adj = 300n;
      const total = unit * BigInt(count) + adj;
      const paid = booking({
        id: "pur-paid",
        shortcode: "PUR-PAID",
        defaultProjectId: projId("proj-1"),
        defaultTrade: "electrical",
        spendingCategoryId: catId("cat-1"),
        lines: [
          line("p1", total, {
            name: "Bundled paid line",
            date: "2026-08-30",
            costType: "tools",
            notes: "Bundled note",
            trade: null,
            projectId: null,
            spendingCategoryId: null,
            fallback: {
              projectId: projId("proj-1"),
              trade: "electrical",
              spendingCategoryId: catId("cat-1"),
            },
            decisions: [
              {
                channel: "assignment",
                field: "name",
                kind: "set",
                value: "Bundled paid line",
                actorKind: "member",
              },
              {
                channel: "assignment",
                field: "costType",
                kind: "set",
                value: "tools",
                actorKind: "member",
              },
            ],
            retirementBlockers: [receiptLineBlocker],
          }),
        ],
      });
      const copyItems = Array.from({ length: count }, (_, i) =>
        line(`c${i + 1}`, unit, {
          name: `Shop item ${i + 1}`,
          date: "2026-09-01",
          costType: "materials",
          trade: "other",
          productId: prodId(`prod-${i + 1}`),
          productQuantity: 1,
        }),
      );
      const copyAdj = line("cadj", adj, {
        name: "Other adjustment",
        date: "2026-09-01",
        costType: "materials",
        lineKind: "other_adjustment",
        trade: null,
      });
      const copy = booking({
        id: "pur-copy",
        shortcode: "PUR-COPY",
        statedTotal: total,
        lines: [...copyItems, copyAdj],
      });

      const plan = planShopRestatement(
        paid,
        copy,
        extras({
          shopOrderTotal: total,
          lineOutings: new Map([[expId("p1"), outingId("out-1")]]),
          effectiveTrades: new Map<ExpenseId, Trade | null>([
            [expId("p1"), "electrical"],
          ]),
        }),
      );
      expect(plan.ok).toBe(true);
      if (!plan.ok || plan.mode !== "split") continue;
      expect(plan.carries).toHaveLength(count + 1);
      for (const itemCarry of plan.carries.slice(0, count)) {
        expect(itemCarry.values).toMatchObject({
          projectId: projId("proj-1"),
          spendingCategoryId: catId("cat-1"),
          trade: "electrical",
          notes: "Bundled note",
          date: "2026-08-30",
          costType: "tools",
          outingId: outingId("out-1"),
        });
      }
      const adjCarry = plan.carries[count]!;
      expect(adjCarry.values.projectId).toBeUndefined();
      expect(adjCarry.values.spendingCategoryId).toBeUndefined();
      expect(adjCarry.values.costType).toBeUndefined();
      expect(adjCarry.values).toMatchObject({
        notes: "Bundled note",
        date: "2026-08-30",
        trade: "electrical",
      });
    }
  });

  it("refuses split when paid line has a product, recorded shares, or is non-principal", () => {
    const copy = booking({
      id: "pur-copy",
      shortcode: "PUR-COPY",
      statedTotal: 1000n,
      lines: [
        line("c1", 500n, { trade: "other" }),
        line("c2", 500n, { trade: "other" }),
      ],
    });
    expect(
      planShopRestatement(
        booking({
          lines: [line("p1", 1000n, { productId: prodId("prod-1") })],
        }),
        copy,
        extras(),
      ).ok,
    ).toBe(false);
    expect(
      planShopRestatement(
        booking({
          lines: [
            line("p1", 1000n, {
              shares: [
                {
                  role: "beneficiary",
                  ledgerPartyId: "party-1" as never,
                  weight: 1,
                },
              ],
            }),
          ],
        }),
        copy,
        extras(),
      ).ok,
    ).toBe(false);
    expect(
      planShopRestatement(
        booking({ lines: [line("p1", 1000n, { lineKind: "shipping" })] }),
        copy,
        extras(),
      ).ok,
    ).toBe(false);
  });

  it("refuses copy attachments, inventory, utility bills, entity links, refunds, offsets, and member edits on copy", () => {
    const paid = booking({ lines: [line("p1", 1000n)] });
    const copy = booking({
      id: "pur-copy",
      shortcode: "PUR-COPY",
      statedTotal: 1000n,
      lines: [line("c1", 1000n, { trade: "other" })],
    });

    for (const flag of [
      { hasAttachmentsOnCopy: true },
      { hasInventoryOnCopy: true },
      { hasUtilityBillsOnCopy: true },
      { hasEntityLinksOnCopy: true },
      { hasExceptionsOnCopy: true },
      { inventoryExpenseIds: new Set([expId("c1")]) },
      { offsetExpenseIds: new Set([expId("p1")]) },
    ] as const) {
      expect(planShopRestatement(paid, copy, extras(flag)).ok).toBe(false);
    }

    const copyEdited = booking({
      ...copy,
      lines: [
        line("c1", 1000n, {
          trade: "other",
          decisions: [
            {
              channel: "assignment",
              field: "notes",
              kind: "set",
              value: "Edited on copy",
              actorKind: "member",
            },
          ],
        }),
      ],
    });
    expect(planShopRestatement(paid, copyEdited, extras()).ok).toBe(false);
  });
});
