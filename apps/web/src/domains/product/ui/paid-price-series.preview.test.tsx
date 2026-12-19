import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { PeriodBars } from "~/ui/data-ink/spark-echarts";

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
    await waitFor(() => expect(chart.querySelector("svg path")).toBeTruthy());
    expect(chart.querySelector("canvas")).toBeNull();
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

it("restores after a finger scrub and drops a lock outside the filtered axis", async () => {
  const points = ["May", "June", "July"].map((period, value) => ({
    period,
    description: period,
    value,
  }));
  const view = render(<PeriodBars label="Orders" points={points} />);
  const chart = screen.getByRole("button", { name: "Orders, July" });
  await waitFor(() => expect(chart.querySelector("svg path")).toBeTruthy());
  expect(chart.querySelector("canvas")).toBeNull();
  const { left, right } = chart.getBoundingClientRect();
  const touch = { pointerType: "touch", pointerId: 2, isPrimary: true };
  fireEvent.pointerDown(chart, { ...touch, clientX: right });
  fireEvent.pointerMove(chart, { ...touch, clientX: left });
  expect(chart.getAttribute("aria-label")).toBe("Orders, May");
  fireEvent.pointerUp(chart, { ...touch, clientX: left });
  fireEvent.click(chart, { detail: 1, clientX: left });
  expect(chart.getAttribute("aria-label")).toBe("Orders, July");
  expect(chart.getAttribute("aria-pressed")).toBe("false");
  fireEvent.pointerDown(chart, { ...touch, clientX: left });
  fireEvent.pointerUp(chart, { ...touch, clientX: left });
  fireEvent.click(chart, { detail: 1, clientX: left });
  expect(chart.getAttribute("aria-pressed")).toBe("true");
  view.rerender(<PeriodBars label="Orders" points={points.slice(1)} />);
  fireEvent.pointerMove(chart, { pointerType: "mouse", clientX: left });
  expect(chart.getAttribute("aria-label")).toBe("Orders, June");
  expect(chart.getAttribute("aria-pressed")).toBe("false");
});
