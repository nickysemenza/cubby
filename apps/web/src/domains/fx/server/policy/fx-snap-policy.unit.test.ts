import { describe, expect, it } from "vite-plus/test";

import {
  type FxSnapAllocation,
  type FxSnapExpense,
  type FxSnapInput,
  type FxSnapPurchase,
  isWithinSanityBand,
  partitionExpensesBySide,
  planForeignPurchaseFxSnap,
} from "./fx-snap-policy";

const purchase = (overrides: Partial<FxSnapPurchase> = {}): FxSnapPurchase => ({
  date: "2026-06-01",
  sourceCurrency: "EUR",
  sourceStatedTotalMinor: null,
  statedTotalMinor: null,
  fxStatus: "estimated",
  fxRate: null,
  fxRateDate: null,
  ...overrides,
});

const foreignLine = (
  id: string,
  sourceCostMinor: number,
  currency = "EUR",
  overrides: Partial<FxSnapExpense> = {},
): FxSnapExpense => ({
  id,
  sourceCurrency: currency,
  sourceCostMinor,
  costMinor: null,
  lineKind: "principal",
  lineBasis: "item_line",
  economicRole: "vendor",
  date: "2026-06-01",
  bookingTransactionKind: null,
  productId: null,
  canRetireLump: false,
  ...overrides,
});

const usdFee = (
  id: string,
  costMinor: bigint,
  overrides: Partial<FxSnapExpense> = {},
): FxSnapExpense => ({
  id,
  sourceCurrency: null,
  sourceCostMinor: null,
  costMinor,
  lineKind: "fee",
  lineBasis: "item_line",
  economicRole: "vendor",
  date: "2026-06-01",
  bookingTransactionKind: null,
  productId: null,
  canRetireLump: false,
  ...overrides,
});

const usdLump = (
  id: string,
  costMinor: bigint,
  canRetireLump: boolean,
  overrides: Partial<FxSnapExpense> = {},
): FxSnapExpense => ({
  id,
  sourceCurrency: null,
  sourceCostMinor: null,
  costMinor,
  lineKind: "principal",
  lineBasis: "allocation",
  economicRole: "vendor",
  date: "2026-06-01",
  bookingTransactionKind: null,
  productId: null,
  canRetireLump,
  ...overrides,
});

const charge = (
  amountMinor: bigint,
  transactionStatus = "posted",
  transactionKind = "purchase",
): FxSnapAllocation => ({ amountMinor, transactionStatus, transactionKind });

const ecb = (rate: number, rateDate = "2026-05-26") => ({ rate, rateDate });

const plan = (input: Partial<FxSnapInput> & Pick<FxSnapInput, "purchase">) =>
  planForeignPurchaseFxSnap({
    expenses: [],
    allocations: [],
    ecbReference: null,
    ...input,
  });

const apewineboxesLines = [
  foreignLine("wine-a", 43690),
  foreignLine("wine-b", 2670),
  foreignLine("wine-c", 9990),
];

describe("planForeignPurchaseFxSnap", () => {
  it("settles a EUR order to its posted charge and pro-rates item costs", () => {
    const result = plan({
      purchase: purchase(),
      expenses: apewineboxesLines,
      allocations: [charge(65518n)],
      ecbReference: ecb(1.1627),
    });

    expect(result).toMatchObject({
      statedTotalMinor: 65518n,
      fxStatus: "settled",
      fxRateDate: null,
      expenseUpdates: [
        { id: "wine-a", costMinor: 50798n },
        { id: "wine-b", costMinor: 3105n },
        { id: "wine-c", costMinor: 11615n },
      ],
    });
    expect(result!.fxRate).toBeCloseTo(655.18 / 563.5, 10);
  });

  it("settles a zero-decimal JPY order", () => {
    const result = plan({
      purchase: purchase({ sourceCurrency: "JPY" }),
      expenses: [foreignLine("ryokan", 37280, "JPY")],
      allocations: [charge(25419n)],
      ecbReference: ecb(0.00682),
    });

    expect(result).toMatchObject({
      statedTotalMinor: 25419n,
      fxStatus: "settled",
      expenseUpdates: [{ id: "ryokan", costMinor: 25419n }],
    });
    expect(result!.fxRate).toBeCloseTo(254.19 / 37280, 12);
  });

  it("keeps a partially settled invoice estimated from the ECB rate", () => {
    const result = plan({
      purchase: purchase({ sourceStatedTotalMinor: 420000 }),
      expenses: [foreignLine("invoice", 420000), usdFee("wise-fee", 2450n)],
      allocations: [charge(23670n)],
      ecbReference: ecb(1.17, "2026-06-02"),
    });

    expect(result).toEqual({
      statedTotalMinor: 491400n,
      fxStatus: "estimated",
      fxRate: 1.17,
      fxRateDate: "2026-06-02",
      expenseUpdates: [{ id: "invoice", costMinor: 491400n }],
      retireExpenseIds: [],
    });
  });

  it("settles a fully paid invoice net of its USD-native transfer fee", () => {
    const result = plan({
      purchase: purchase({ sourceStatedTotalMinor: 420000 }),
      expenses: [foreignLine("invoice", 420000), usdFee("wise-fee", 2450n)],
      allocations: [charge(23670n), charge(472173n)],
      ecbReference: ecb(1.17),
    });

    expect(result).toMatchObject({
      statedTotalMinor: 493393n,
      fxStatus: "settled",
      expenseUpdates: [{ id: "invoice", costMinor: 493393n }],
    });
    expect(result!.fxRate).toBeCloseTo(4933.93 / 4200, 10);
  });

  it("nets a Wise fee Expense out of the settled principal", () => {
    const result = plan({
      purchase: purchase({ sourceStatedTotalMinor: 415000 }),
      expenses: [foreignLine("invoice", 415000), usdFee("wise-fee", 2333n)],
      allocations: [charge(490226n)],
      ecbReference: ecb(1.17),
    });

    expect(result).toMatchObject({
      statedTotalMinor: 487893n,
      fxStatus: "settled",
      expenseUpdates: [{ id: "invoice", costMinor: 487893n }],
    });
  });

  it("does not net a fee twice when a separate fee transaction carries it", () => {
    const result = plan({
      purchase: purchase({ sourceStatedTotalMinor: 415000 }),
      expenses: [foreignLine("invoice", 415000), usdFee("wise-fee", 2333n)],
      allocations: [charge(487893n), charge(2333n, "posted", "fee")],
      ecbReference: ecb(1.17),
    });

    expect(result?.statedTotalMinor).toBe(487893n);
  });

  it("excludes refunds from the realized rate and item prices", () => {
    const withoutRefund = plan({
      purchase: purchase(),
      expenses: apewineboxesLines,
      allocations: [charge(65518n)],
      ecbReference: ecb(1.1627),
    });
    const withRefund = plan({
      purchase: purchase(),
      expenses: apewineboxesLines,
      allocations: [charge(65518n), charge(-4210n, "posted", "refund")],
      ecbReference: ecb(1.1627),
    });

    expect(withRefund).toEqual(withoutRefund);
  });

  it("never overwrites a manual FX figure", () => {
    expect(
      plan({
        purchase: purchase({ fxStatus: "manual" }),
        expenses: apewineboxesLines,
        allocations: [charge(65518n)],
        ecbReference: ecb(1.1627),
      }),
    ).toBeNull();
  });

  it("ignores a domestic purchase", () => {
    expect(
      plan({
        purchase: purchase({
          sourceCurrency: null,
          sourceStatedTotalMinor: 65_000,
        }),
        allocations: [charge(65518n)],
      }),
    ).toBeNull();
  });

  it("snaps item costs to a pending charge, then settles once it posts", () => {
    const lines = [foreignLine("sofa", 160000), foreignLine("table", 80000)];
    const pending = plan({
      purchase: purchase(),
      expenses: lines,
      allocations: [charge(281137n, "pending")],
      ecbReference: ecb(1.17, "2026-07-01"),
    });

    expect(pending).toMatchObject({
      statedTotalMinor: 281137n,
      fxStatus: "estimated",
      fxRateDate: "2026-07-01",
      expenseUpdates: [
        { id: "sofa", costMinor: 187425n },
        { id: "table", costMinor: 93712n },
      ],
    });

    const posted = plan({
      purchase: purchase({
        statedTotalMinor: pending!.statedTotalMinor,
        fxStatus: pending!.fxStatus,
        fxRate: pending!.fxRate,
        fxRateDate: pending!.fxRateDate,
      }),
      expenses: lines.map((line, index) => ({
        ...line,
        costMinor: pending!.expenseUpdates[index]!.costMinor,
      })),
      allocations: [charge(281137n, "posted")],
      ecbReference: ecb(1.17, "2026-07-01"),
    });

    expect(posted).toEqual({
      statedTotalMinor: 281137n,
      fxStatus: "settled",
      fxRate: pending!.fxRate,
      fxRateDate: null,
      expenseUpdates: [],
      retireExpenseIds: [],
    });
  });

  it("retires a redundant USD lump when itemized EUR lines take its spend", () => {
    const result = plan({
      purchase: purchase({ statedTotalMinor: 65518n }),
      expenses: [...apewineboxesLines, usdLump("bank-lump", 65518n, true)],
      allocations: [charge(65518n)],
      ecbReference: ecb(1.1627),
    });

    expect(result).toMatchObject({
      statedTotalMinor: 65518n,
      fxStatus: "settled",
      expenseUpdates: [
        { id: "wine-a", costMinor: 50798n },
        { id: "wine-b", costMinor: 3105n },
        { id: "wine-c", costMinor: 11615n },
      ],
      retireExpenseIds: ["bank-lump"],
    });
  });

  it("leaves EUR lines unpriced beside a source-claimed USD lump", () => {
    const result = plan({
      purchase: purchase({ statedTotalMinor: 65518n }),
      expenses: [...apewineboxesLines, usdLump("bank-lump", 65518n, false)],
      allocations: [charge(65518n)],
      ecbReference: ecb(1.1627),
    });

    expect(result).toMatchObject({
      statedTotalMinor: 65518n,
      fxStatus: "settled",
      expenseUpdates: [],
      retireExpenseIds: [],
    });
  });

  it("keeps a retirable lump when the EUR lines cover only part of the order", () => {
    const result = plan({
      purchase: purchase({
        statedTotalMinor: 65518n,
        sourceStatedTotalMinor: 60000,
      }),
      expenses: [...apewineboxesLines, usdLump("bank-lump", 65518n, true)],
      allocations: [charge(65518n)],
      ecbReference: ecb(1.1627),
    });

    expect(result?.expenseUpdates).toEqual([]);
    expect(result?.retireExpenseIds).toEqual([]);
  });

  it("prices VAT refund lines from the refund allocation without shifting item costs", () => {
    const result = plan({
      purchase: purchase({
        date: "2026-06-01",
        sourceStatedTotalMinor: 255000,
      }),
      expenses: [
        foreignLine("bag-a", 170000),
        foreignLine("bag-b", 85000),
        foreignLine("vat-refund", -31850, "EUR", {
          lineKind: "tax",
          date: "2026-06-15",
        }),
        foreignLine("vat-fee", 600, "EUR", {
          lineKind: "fee",
          date: "2026-06-15",
        }),
      ],
      allocations: [
        charge(281137n, "posted", "purchase"),
        charge(-31470n, "posted", "refund"),
      ],
      ecbReference: ecb(1.1),
    });

    expect(result).toMatchObject({
      statedTotalMinor: 281137n,
      fxStatus: "settled",
      fxRateDate: null,
      expenseUpdates: [
        { id: "bag-a", costMinor: 187425n },
        { id: "bag-b", costMinor: 93712n },
        { id: "vat-refund", costMinor: -32074n },
        { id: "vat-fee", costMinor: 604n },
      ],
      retireExpenseIds: [],
    });
    expect(result!.fxRate).toBeCloseTo(2811.37 / 2550, 10);
  });

  it("keeps a same-day refund fee on the refund side when charge lines already cover sourceStatedTotalMinor", () => {
    const result = plan({
      purchase: purchase({
        date: "2026-06-01",
        sourceStatedTotalMinor: 255000,
      }),
      expenses: [
        foreignLine("bag-a", 170000),
        foreignLine("bag-b", 85000),
        foreignLine("vat-refund", -31850, "EUR", { lineKind: "tax" }),
        foreignLine("vat-fee", 600, "EUR", { lineKind: "fee" }),
      ],
      allocations: [
        charge(281137n, "posted", "purchase"),
        charge(-31470n, "posted", "refund"),
      ],
      ecbReference: ecb(1.1),
    });

    expect(result?.expenseUpdates).toEqual([
      { id: "bag-a", costMinor: 187425n },
      { id: "bag-b", costMinor: 93712n },
      { id: "vat-refund", costMinor: -32074n },
      { id: "vat-fee", costMinor: 604n },
    ]);
  });

  it("keeps a negative receipt discount line in the charge-side weights", () => {
    const result = plan({
      purchase: purchase({ sourceStatedTotalMinor: 9000 }),
      expenses: [
        foreignLine("jacket", 10000),
        foreignLine("coupon", -1000, "EUR", { lineKind: "discount" }),
      ],
      allocations: [charge(10500n)],
      ecbReference: ecb(1.16),
    });

    expect(result).toMatchObject({
      statedTotalMinor: 10500n,
      fxStatus: "settled",
      expenseUpdates: [
        { id: "jacket", costMinor: 11667n },
        { id: "coupon", costMinor: -1167n },
      ],
      retireExpenseIds: [],
    });
    expect(result!.fxRate).toBeCloseTo(105 / 90, 10);
  });

  it("keeps a same-day receipt credit on the charge side when there is no refund", () => {
    const result = plan({
      purchase: purchase({ sourceStatedTotalMinor: 9000 }),
      expenses: [
        foreignLine("room", 10000),
        foreignLine("deposit", -1000, "EUR", {
          lineKind: "other_adjustment",
        }),
      ],
      allocations: [charge(10500n)],
      ecbReference: ecb(1.16),
    });

    expect(result).toMatchObject({
      statedTotalMinor: 10500n,
      fxStatus: "settled",
      expenseUpdates: [
        { id: "room", costMinor: 11667n },
        { id: "deposit", costMinor: -1167n },
      ],
      retireExpenseIds: [],
    });
  });

  it("prices refund-side lines at the charge rate when no refund allocation exists yet", () => {
    const result = plan({
      purchase: purchase({
        date: "2026-06-01",
        sourceStatedTotalMinor: 255000,
      }),
      expenses: [
        foreignLine("bag-a", 170000),
        foreignLine("bag-b", 85000),
        foreignLine("vat-refund", -31850, "EUR", {
          lineKind: "tax",
          date: "2026-06-15",
        }),
        foreignLine("vat-fee", 600, "EUR", {
          lineKind: "fee",
          date: "2026-06-15",
        }),
      ],
      allocations: [charge(281137n, "posted", "purchase")],
      ecbReference: ecb(1.1),
    });

    // Charge rate is 2811.37 / 2550; net refund -€312.50 converts to -$344.53.
    expect(result).toMatchObject({
      statedTotalMinor: 281137n,
      fxStatus: "settled",
      expenseUpdates: [
        { id: "bag-a", costMinor: 187425n },
        { id: "bag-b", costMinor: 93712n },
        { id: "vat-refund", costMinor: -35114n },
        { id: "vat-fee", costMinor: 661n },
      ],
      retireExpenseIds: [],
    });
  });

  it("prices refund-side lines from a pending refund allocation when no posted refund exists", () => {
    const result = plan({
      purchase: purchase({
        date: "2026-06-01",
        sourceStatedTotalMinor: 255000,
      }),
      expenses: [
        foreignLine("bag-a", 170000),
        foreignLine("bag-b", 85000),
        foreignLine("vat-refund", -31850, "EUR", {
          lineKind: "tax",
          date: "2026-06-15",
        }),
        foreignLine("vat-fee", 600, "EUR", {
          lineKind: "fee",
          date: "2026-06-15",
        }),
      ],
      allocations: [
        charge(281137n, "posted", "purchase"),
        charge(-31470n, "pending", "refund"),
      ],
      ecbReference: ecb(1.1),
    });

    expect(result?.expenseUpdates).toEqual([
      { id: "bag-a", costMinor: 187425n },
      { id: "bag-b", costMinor: 93712n },
      { id: "vat-refund", costMinor: -32074n },
      { id: "vat-fee", costMinor: 604n },
    ]);
  });

  it("does not subtract a refund-kiosk USD fee from the charge principal", () => {
    const byDate = plan({
      purchase: purchase({
        date: "2026-06-01",
        sourceStatedTotalMinor: 255000,
      }),
      expenses: [
        foreignLine("bag-a", 170000),
        foreignLine("bag-b", 85000),
        foreignLine("vat-refund", -31850, "EUR", {
          lineKind: "tax",
          date: "2026-06-15",
        }),
        usdFee("kiosk-fee", 600n, { date: "2026-06-15" }),
      ],
      allocations: [
        charge(281137n, "posted", "purchase"),
        charge(-31470n, "posted", "refund"),
      ],
      ecbReference: ecb(1.1),
    });

    // Charge stays $2,811.37; refund line absorbs the $6.00 fee netted inside -$314.70.
    expect(byDate).toMatchObject({
      statedTotalMinor: 281137n,
      fxStatus: "settled",
      expenseUpdates: [
        { id: "bag-a", costMinor: 187425n },
        { id: "bag-b", costMinor: 93712n },
        { id: "vat-refund", costMinor: -32070n },
      ],
      retireExpenseIds: [],
    });

    const byBookingLink = plan({
      purchase: purchase({
        date: "2026-06-01",
        sourceStatedTotalMinor: 255000,
      }),
      expenses: [
        foreignLine("bag-a", 170000),
        foreignLine("bag-b", 85000),
        foreignLine("vat-refund", -31850, "EUR", { lineKind: "tax" }),
        usdFee("kiosk-fee", 600n, { bookingTransactionKind: "refund" }),
      ],
      allocations: [
        charge(281137n, "posted", "purchase"),
        charge(-31470n, "posted", "refund"),
      ],
      ecbReference: ecb(1.1),
    });

    expect(byBookingLink).toEqual(byDate);
  });

  it("keeps a charge-side USD transfer fee on the charge when a later refund also exists", () => {
    const result = plan({
      purchase: purchase({
        date: "2026-06-01",
        sourceStatedTotalMinor: 415000,
      }),
      expenses: [
        foreignLine("invoice", 415000),
        usdFee("wise-fee", 2333n, { date: "2026-06-02" }),
        foreignLine("vat-refund", -31850, "EUR", {
          lineKind: "tax",
          date: "2026-06-15",
        }),
        usdFee("kiosk-fee", 600n, { date: "2026-06-15" }),
      ],
      allocations: [
        charge(490226n, "posted", "purchase"),
        charge(-31470n, "posted", "refund"),
      ],
      ecbReference: ecb(1.17),
    });

    expect(result).toMatchObject({
      statedTotalMinor: 487893n,
      fxStatus: "settled",
      expenseUpdates: [
        { id: "invoice", costMinor: 487893n },
        { id: "vat-refund", costMinor: -32070n },
      ],
      retireExpenseIds: [],
    });
  });

  it("retires a charge-side USD lump even when refund-side foreign lines exist", () => {
    const result = plan({
      purchase: purchase({
        date: "2026-06-01",
        sourceStatedTotalMinor: 255000,
        statedTotalMinor: 281137n,
      }),
      expenses: [
        foreignLine("bag-a", 170000),
        foreignLine("bag-b", 85000),
        foreignLine("vat-refund", -31850, "EUR", {
          lineKind: "tax",
          date: "2026-06-15",
        }),
        foreignLine("vat-fee", 600, "EUR", {
          lineKind: "fee",
          date: "2026-06-15",
        }),
        usdLump("bank-lump", 281137n, true),
      ],
      allocations: [
        charge(281137n, "posted", "purchase"),
        charge(-31470n, "posted", "refund"),
      ],
      ecbReference: ecb(1.1),
    });

    expect(result).toMatchObject({
      statedTotalMinor: 281137n,
      fxStatus: "settled",
      expenseUpdates: [
        { id: "bag-a", costMinor: 187425n },
        { id: "bag-b", costMinor: 93712n },
        { id: "vat-refund", costMinor: -32074n },
        { id: "vat-fee", costMinor: 604n },
      ],
      retireExpenseIds: ["bank-lump"],
    });
  });

  it("treats positive discount clawbacks as refund-side and ignores non-vendor reimbursements", () => {
    const result = plan({
      purchase: purchase({
        date: "2026-06-01",
        sourceStatedTotalMinor: 9000,
      }),
      expenses: [
        foreignLine("item-a", 7000),
        foreignLine("item-b", 3000),
        foreignLine("promo", -1000, "EUR", { lineKind: "discount" }),
        foreignLine("item-b-return", -3000, "EUR", { date: "2026-06-05" }),
        foreignLine("promo-clawback", 300, "EUR", {
          lineKind: "discount",
          date: "2026-06-05",
        }),
        foreignLine("roommate-split", -4500, "EUR", {
          economicRole: "reimbursement",
        }),
      ],
      allocations: [
        charge(10500n, "posted", "purchase"),
        charge(-3150n, "posted", "refund"),
      ],
      ecbReference: ecb(1.16),
    });

    expect(result).toMatchObject({
      statedTotalMinor: 10500n,
      fxStatus: "settled",
      expenseUpdates: [
        { id: "item-a", costMinor: 8167n },
        { id: "item-b", costMinor: 3500n },
        { id: "promo", costMinor: -1167n },
        { id: "item-b-return", costMinor: -3500n },
        { id: "promo-clawback", costMinor: 350n },
      ],
      retireExpenseIds: [],
    });
  });

  it("returns null offline with no charges to settle against", () => {
    expect(
      plan({ purchase: purchase(), expenses: apewineboxesLines }),
    ).toBeNull();
  });

  it("returns null when nothing would change", () => {
    const first = plan({
      purchase: purchase(),
      expenses: apewineboxesLines,
      allocations: [charge(65518n)],
      ecbReference: ecb(1.1627),
    })!;
    expect(
      plan({
        purchase: purchase({
          statedTotalMinor: first.statedTotalMinor,
          fxStatus: first.fxStatus,
          fxRate: first.fxRate,
          fxRateDate: first.fxRateDate,
        }),
        expenses: apewineboxesLines.map((line, index) => ({
          ...line,
          costMinor: first.expenseUpdates[index]!.costMinor,
        })),
        allocations: [charge(65518n)],
      }),
    ).toBeNull();
  });

  it("partitions other_adjustment lines booked to a refund transaction onto the refund side", () => {
    const item = foreignLine("item", 10_000, "EUR");
    const refundAdj = foreignLine("refund-adj", -2_000, "EUR", {
      lineKind: "other_adjustment",
      date: item.date,
      bookingTransactionKind: "refund",
    });
    const order = purchase({ date: item.date, sourceStatedTotalMinor: 8_000 });
    const allocations = [charge(11_000n, "posted", "purchase")];
    const unlinked = { ...refundAdj, bookingTransactionKind: null };
    expect(
      partitionExpensesBySide(order, "EUR", [item, unlinked], allocations),
    ).toEqual({ charge: [item, unlinked], refund: [] });
    expect(
      partitionExpensesBySide(order, "EUR", [item, refundAdj], allocations),
    ).toEqual({ charge: [item], refund: [refundAdj] });
  });

  it("partitions an exact refund-paired negative adjustment onto the refund side when bookingTransactionCode and allocation transactionCode match", () => {
    const item = foreignLine("item", 10_000, "EUR", { costMinor: 11_000n });
    const pairedAdj = foreignLine("paired-adj", -2_000, "EUR", {
      costMinor: -2_200n,
      lineKind: "other_adjustment",
      bookingTransactionCode: "FTX-ADJ",
      bookingTransactionKind: "adjustment",
    });
    const split = partitionExpensesBySide(
      purchase({ date: "2026-01-15", sourceStatedTotalMinor: 10_000 }),
      "EUR",
      [item, pairedAdj],
      [
        {
          transactionCode: "FTX-CHG",
          amountMinor: 11_000n,
          transactionStatus: "posted",
          transactionKind: "purchase",
        },
        {
          transactionCode: "FTX-ADJ",
          amountMinor: -2_200n,
          transactionStatus: "posted",
          transactionKind: "adjustment",
        },
      ],
    );
    expect(split).toEqual({ charge: [item], refund: [pairedAdj] });
  });
});

describe("isWithinSanityBand", () => {
  it("allows ±15% with a one-dollar floor", () => {
    expect(isWithinSanityBand(200n, 100n)).toBe(true);
    expect(isWithinSanityBand(201n, 100n)).toBe(false);
    expect(isWithinSanityBand(115000n, 100000n)).toBe(true);
    expect(isWithinSanityBand(115001n, 100000n)).toBe(false);
    expect(isWithinSanityBand(1n, 0n)).toBe(false);
  });
});
