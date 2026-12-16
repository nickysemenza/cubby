import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";

import {
  readSourceMoneyMeta,
  SourceMoneySubtext,
} from "./source-money-subtext";

describe("SourceMoneySubtext", () => {
  it("renders EUR settled amount with exchange rate", () => {
    render(
      <SourceMoneySubtext
        sourceCurrency="EUR"
        sourceMinor={56350}
        fxStatus="settled"
        fxRate={1.1627}
        showRate
      />,
    );

    expect(screen.getByText("€563.50")).toBeTruthy();
    expect(screen.getByText("· 1 EUR = 1.1627 USD")).toBeTruthy();
    expect(screen.queryByText("Est.")).toBeNull();
  });

  it("renders Est. badge and inverted rate for JPY", () => {
    render(
      <SourceMoneySubtext
        sourceCurrency="JPY"
        sourceMinor={37280}
        fxStatus="estimated"
        fxRate={1 / 148.5}
        showRate
      />,
    );

    expect(screen.getByText("¥37,280")).toBeTruthy();
    expect(screen.getByText("Est.")).toBeTruthy();
    expect(screen.getByText("· 1 USD = 148.5 JPY")).toBeTruthy();
  });

  it("extracts metadata for Purchase statedTotal and Expense cost", () => {
    expect(
      readSourceMoneyMeta("purchase", "statedTotal", {
        sourceCurrency: "EUR",
        sourceStatedTotalMinor: 420000,
        fxStatus: "settled",
        fxRate: 1.16165,
      }),
    ).toEqual({
      sourceCurrency: "EUR",
      sourceMinor: 420000,
      fxStatus: "settled",
      fxRate: 1.16165,
    });

    expect(
      readSourceMoneyMeta("expense", "cost", {
        sourceCurrency: "EUR",
        sourceCostMinor: 43690,
      }),
    ).toEqual({
      sourceCurrency: "EUR",
      sourceMinor: 43690,
    });

    expect(
      readSourceMoneyMeta("expense", "cost", {
        sourceCurrency: null,
        sourceCostMinor: null,
      }),
    ).toBeNull();
  });

  it("omits the purchase source total from the itemized expense total", () => {
    expect(
      readSourceMoneyMeta("purchase", "expenseTotal", {
        sourceCurrency: "EUR",
        sourceStatedTotalMinor: 4800,
        fxStatus: "settled",
        fxRate: 1.16275,
      }),
    ).toBeNull();
  });
});
