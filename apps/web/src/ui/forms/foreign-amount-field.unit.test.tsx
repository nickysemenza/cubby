import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import { ForeignAmountInput } from "./foreign-amount-field";

describe("ForeignAmountInput", () => {
  it("displays EUR minor units as 2-decimal major units with € prefix", () => {
    render(
      <ForeignAmountInput
        currency="EUR"
        minorValue={56350}
        onMinorChange={vi.fn()}
      />,
    );

    expect(screen.getByText("€")).toBeTruthy();
    const input = screen.getByRole("textbox");
    expect((input as HTMLInputElement).value).toBe("563.50");
  });

  it("displays JPY minor units with 0 decimals and ¥ prefix", () => {
    render(
      <ForeignAmountInput
        currency="JPY"
        minorValue={37280}
        onMinorChange={vi.fn()}
      />,
    );

    expect(screen.getByText("¥")).toBeTruthy();
    const input = screen.getByRole("textbox");
    expect((input as HTMLInputElement).value).toBe("37,280");
  });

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
