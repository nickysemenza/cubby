import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vite-plus/test";

import { computeDualCost } from "~/lib/quantity-presentation-core";

import { DualCostCell, DualCostSummaryInline } from "./dual-cost-display";

it("identifies the known price when the preferred price is missing", () => {
  const { rerender } = render(
    <DualCostCell emphasize="used" usedCost={null} checkoutCost={0} />,
  );
  expect(screen.getByText("~$0")).toBeTruthy();
  expect(screen.getByText("buy")).toBeTruthy();

  rerender(<DualCostCell emphasize="checkout" usedCost={0} />);
  expect(screen.getByText("used")).toBeTruthy();
});

it("shows a five-cent checkout overage despite subtraction rounding", () => {
  render(<DualCostCell emphasize="used" usedCost={1.1} checkoutCost={1.15} />);
  expect(screen.getByText("(buy ~$1.15)")).toBeTruthy();
  fireEvent.pointerEnter(screen.getByText("~$1.10").parentElement!);
  expect(screen.getByText("Difference")).toBeTruthy();
  expect(screen.getByText("+$0.05")).toBeTruthy();
});

it("keeps both cell amounts visible when used exceeds checkout and never prints a negative overage", () => {
  render(
    <DualCostCell emphasize="checkout" usedCost={10} checkoutCost={9.6} />,
  );
  expect(screen.getByText("~$9.60")).toBeTruthy();
  expect(screen.getByText("(used ~$10)")).toBeTruthy();
  fireEvent.pointerEnter(screen.getByText("~$9.60").parentElement!);
  const tooltip = screen.getByRole("tooltip");
  expect(tooltip.textContent).toContain("Difference");
  expect(tooltip.textContent).toContain("\u2212$0.40");
  expect(tooltip.textContent).not.toMatch(/overage/i);
});

it("shows neutral Difference in summary tooltip when used exceeds checkout", () => {
  const summary = computeDualCost([
    { estimatedCost: 12, checkoutCost: 9.5 },
    { estimatedCost: 3.5, checkoutCost: 4 },
  ]);
  render(<DualCostSummaryInline summary={summary} />);
  expect(screen.getByText("to buy")).toBeTruthy();
  expect(screen.getByText("used")).toBeTruthy();
  fireEvent.pointerEnter(
    screen.getByText("to buy").closest("span.cursor-help")!,
  );
  const tooltip = screen.getByRole("tooltip");
  expect(tooltip.textContent).toContain("Difference");
  expect(tooltip.textContent).toContain("\u2212$2");
  expect(tooltip.textContent).not.toMatch(/overage/i);
});
