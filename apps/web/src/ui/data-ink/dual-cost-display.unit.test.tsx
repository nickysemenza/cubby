import { render, screen } from "@testing-library/react";
import { expect, it } from "vite-plus/test";

import { DualCostCell } from "./dual-cost-display";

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
});
