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
  expect(screen.getByText("Package overage")).toBeTruthy();
  expect(screen.getByText("+$0.05")).toBeTruthy();
});

it("keeps both cell amounts visible when used exceeds checkout without pantry stock and never prints a negative overage", () => {
  render(
    <DualCostCell
      emphasize="checkout"
      usedCost={10}
      checkoutCost={9.6}
      hasAllocatedStock={false}
    />,
  );
  expect(screen.getByText("~$9.60")).toBeTruthy();
  expect(screen.getByText("(used ~$10)")).toBeTruthy();
  fireEvent.pointerEnter(screen.getByText("~$9.60").parentElement!);
  const tooltip = screen.getByRole("tooltip");
  expect(tooltip.textContent).toContain("Difference");
  expect(tooltip.textContent).toContain("-$0.40");
  expect(tooltip.textContent).not.toMatch(/overage/i);
  expect(tooltip.textContent).not.toMatch(/pantry/i);
});

it("attributes a negative cell difference to the pantry only when stock was allocated", () => {
  render(
    <DualCostCell
      emphasize="checkout"
      usedCost={10}
      checkoutCost={5}
      hasAllocatedStock
    />,
  );
  fireEvent.pointerEnter(screen.getByText("~$5").parentElement!);
  const tooltip = screen.getByRole("tooltip");
  expect(tooltip.textContent).toContain("Saved from pantry");
  expect(tooltip.textContent).toContain("$5");
  expect(tooltip.textContent).not.toMatch(/overage/i);
});

it("shows neutral Difference in summary tooltip when used exceeds checkout with no pantry stock", () => {
  const summary = computeDualCost([
    { estimatedCost: 12, checkoutCost: 9.5, hasAllocatedStock: false },
    { estimatedCost: 3.5, checkoutCost: 4, hasAllocatedStock: false },
  ]);
  render(<DualCostSummaryInline summary={summary} />);
  expect(screen.getByText("to buy")).toBeTruthy();
  expect(screen.getByText("used")).toBeTruthy();
  fireEvent.pointerEnter(
    screen.getByText("to buy").closest("span.cursor-help")!,
  );
  const tooltip = screen.getByRole("tooltip");
  expect(tooltip.textContent).toContain("Difference");
  expect(tooltip.textContent).toContain("-$2");
  expect(tooltip.textContent).not.toMatch(/overage/i);
  expect(tooltip.textContent).not.toMatch(/pantry/i);
});

it("shows Saved from pantry in summary tooltip when stock was allocated", () => {
  const summary = computeDualCost([
    { estimatedCost: 10, checkoutCost: 5, hasAllocatedStock: true },
  ]);
  render(<DualCostSummaryInline summary={summary} />);
  fireEvent.pointerEnter(
    screen.getByText("to buy").closest("span.cursor-help")!,
  );
  const tooltip = screen.getByRole("tooltip");
  expect(tooltip.textContent).toContain("Saved from pantry");
  expect(tooltip.textContent).toContain("$5");
  expect(tooltip.textContent).not.toMatch(/overage/i);
});
