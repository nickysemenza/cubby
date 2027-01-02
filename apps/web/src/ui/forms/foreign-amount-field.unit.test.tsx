import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import { ForeignAmountInput } from "./foreign-amount-field";

describe("ForeignAmountInput", () => {
  it("disables input when no foreign currency is selected", () => {
    render(
      <ForeignAmountInput
        currency={null}
        minorValue={null}
        onMinorChange={vi.fn()}
      />,
    );

    const input = screen.getByRole("textbox");
    expect((input as HTMLInputElement).disabled).toBe(true);
  });
});
