import { testShortcode } from "@cubby/schemas/testing";
import { render, screen, waitFor } from "@testing-library/react";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";

import { PaidPriceSeries, PaidPriceCell } from "./paid-price-series";

it("locks on a real purchase and never substitutes a different date on a sparse peer", async () => {
  const harness = createEditorBrowserTestHarness();
  const one = testShortcode("product", "first");
  const two = testShortcode("product", "second");
  const restore = overrideOperationDispatch(async (operation) => {
    if (operation !== "product.paidPrices")
      throw new Error("Unexpected " + operation);
    return {
      ok: true,
      data: [
        { productId: one, date: "2026-05-03", quantity: 1, costMinor: 600 },
        { productId: one, date: "2026-05-02", quantity: 3, costMinor: 900 },
        { productId: one, date: "2026-05-02", quantity: 1, costMinor: 500 },
        { productId: two, date: "2026-05-01", quantity: 1, costMinor: 100 },
        { productId: two, date: "2026-05-03", quantity: 1, costMinor: 0 },
      ].map((line, index) => ({
        ...line,
        expenseName: "Receipt " + index,
        expenseId: testShortcode("expense", "receipt-" + index),
      })),
    };
  });
  try {
    render(
      <PaidPriceSeries ids={[one, two]}>
        <PaidPriceCell id={one} />
        <PaidPriceCell id={two} />
      </PaidPriceSeries>,
      { wrapper: harness.wrapper },
    );
    const [chart] = await screen.findAllByRole("button", {
      name: /Receipt prices per stock unit/,
    });
    if (!chart) throw new Error("Missing first product chart");
    chart.focus();
    await userEvent.keyboard("{Home}{Enter}");
    await waitFor(() =>
      expect(chart.getAttribute("aria-pressed")).toBe("true"),
    );
    expect(
      screen.getByRole("button", {
        name: /Inspect purchases on 2026-05-02, \$3.5/,
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /2026-05-02, no observation/ }),
    ).toBeTruthy();
    await userEvent.keyboard("{Escape}");
    await waitFor(() =>
      expect(
        screen.getAllByRole("button", {
          name: /Inspect purchases on 2026-05-03/,
        }),
      ).toHaveLength(2),
    );
  } finally {
    restore();
    harness.dispose();
  }
});
