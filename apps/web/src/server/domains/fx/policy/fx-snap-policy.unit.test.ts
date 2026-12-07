import { describe, expect, it } from "vitest";

import {
  type FxSnapAllocation,
  type FxSnapExpense,
  type FxSnapInput,
  type FxSnapPurchase,
  isWithinSanityBand,
  planForeignPurchaseFxSnap,
} from "./fx-snap-policy";

const purchase = (overrides: Partial<FxSnapPurchase> = {}): FxSnapPurchase => ({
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
): FxSnapExpense => ({
  id,
  sourceCurrency: currency,
  sourceCostMinor,
  costMinor: null,
  lineKind: "principal",
  lineBasis: "item_line",
  productId: null,
  canRetireLump: false,
});

const usdFee = (id: string, costMinor: bigint): FxSnapExpense => ({
  id,
  sourceCurrency: null,
  sourceCostMinor: null,
  costMinor,
  lineKind: "fee",
  lineBasis: "item_line",
  productId: null,
  canRetireLump: false,
});

const usdLump = (
  id: string,
  costMinor: bigint,
  canRetireLump: boolean,
): FxSnapExpense => ({
  id,
  sourceCurrency: null,
  sourceCostMinor: null,
  costMinor,
  lineKind: "principal",
  lineBasis: "allocation",
  productId: null,
  canRetireLump,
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
        purchase: purchase({ sourceCurrency: null }),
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
});

describe("isWithinSanityBand", () => {
  it("allows ±15% with a one-dollar floor", () => {
    expect(isWithinSanityBand(115n, 100n)).toBe(true);
    expect(isWithinSanityBand(115000n, 100000n)).toBe(true);
    expect(isWithinSanityBand(115001n, 100000n)).toBe(false);
    expect(isWithinSanityBand(1n, 0n)).toBe(false);
  });
});
