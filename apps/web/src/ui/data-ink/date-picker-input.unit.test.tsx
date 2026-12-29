import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";

import { DatePickerInput } from "./date-picker-input";

it("commits a typed date before focus enters another popover", () => {
  const onChange = vi.fn();
  const onBlur = vi.fn();
  render(
    <>
      <DatePickerInput
        aria-label="Date"
        value={null}
        onChange={onChange}
        onBlur={onBlur}
      />
      <div data-slot="popover-content">
        <button type="button">Other popover</button>
      </div>
    </>,
  );

  const input = screen.getByRole("textbox", { name: "Date" });
  act(() => input.focus());
  fireEvent.change(input, { target: { value: "2026-12-01" } });
  act(() => screen.getByRole("button", { name: "Other popover" }).focus());

  expect(onChange).toHaveBeenCalledExactlyOnceWith("2026-12-01");
  expect(onBlur).toHaveBeenCalledOnce();
});
