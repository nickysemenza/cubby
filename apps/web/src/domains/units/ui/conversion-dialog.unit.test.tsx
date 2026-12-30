import { manualUnitMapping } from "@cubby/schemas/unitmapping";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it } from "vite-plus/test";

import { ConversionDialog } from "./conversion-dialog";
import { UnitMappingGraph } from "./unit-mapping-graph";

it("recalculates zero and clears old results and paths for an incomplete amount", () => {
  render(
    <ConversionDialog
      mappings={[
        manualUnitMapping({ value: 1, unit: "cup" }, { value: 200, unit: "g" }),
      ]}
      kinds={["weight"]}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Convert" }));
  const dialog = screen.getByRole("dialog");
  const results = within(dialog).getByRole("heading", {
    name: "Conversion Results",
  }).parentElement!;
  expect(within(results).getByText(/200\s*g/)).toBeTruthy();
  expect(results.textContent).toContain("→");

  const value = within(dialog).getByLabelText("Amount Value");
  const unit = within(dialog).getByLabelText("Amount Unit");
  fireEvent.change(value, { target: { value: "0" } });
  fireEvent.blur(value);
  expect(within(results).getByText(/^0\s*g$/)).toBeTruthy();

  fireEvent.change(value, { target: { value: "" } });
  fireEvent.blur(value);
  expect(
    within(dialog).queryByRole("heading", { name: "Conversion Results" }),
  ).toBeNull();
  expect(dialog.textContent).not.toContain("→");

  fireEvent.change(value, { target: { value: "1" } });
  fireEvent.blur(value);
  expect(
    within(dialog).getByRole("heading", { name: "Conversion Results" }),
  ).toBeTruthy();
  fireEvent.change(unit, { target: { value: "  " } });
  expect(
    within(dialog).queryByRole("heading", { name: "Conversion Results" }),
  ).toBeNull();
  expect(dialog.textContent).not.toContain("→");
});

it("uses the restricted coverage kinds for the row markers", () => {
  render(
    <ConversionDialog
      mappings={[
        manualUnitMapping({ value: 1, unit: "cup" }, { value: 200, unit: "g" }),
      ]}
      kinds={["weight"]}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Convert" }));
  const table = screen.getByRole("table");
  expect(within(table).getByText("Weight: no conversion")).toBeTruthy();
  expect(within(table).queryByText("Weight: convertible")).toBeNull();
});

it("keeps custom mass-prefixed units and hides recognized nutrient links by default", () => {
  const mappings = [
    manualUnitMapping(
      { value: 1, unit: "each" },
      { value: 40, unit: "g sample" },
    ),
    manualUnitMapping(
      { value: 1, unit: "each" },
      { value: 20, unit: "kcal fat" },
    ),
  ];
  const { rerender } = render(<UnitMappingGraph mappings={mappings} />);
  fireEvent.click(
    screen.getByRole("button", { name: "Conversion connections" }),
  );
  expect(screen.getByText("each ↔ g sample")).toBeTruthy();
  expect(screen.queryByText("each ↔ kcal fat")).toBeNull();
  rerender(<UnitMappingGraph mappings={mappings} includeNutrients />);
  expect(screen.getByText("each ↔ kcal fat")).toBeTruthy();
});
