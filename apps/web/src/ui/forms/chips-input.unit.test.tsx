import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import { ChipsInput } from "./chips-input";

describe("ChipsInput Enter handling", () => {
  it("Enter with text adds a chip (normalized); Enter on empty input calls onEmptyEnter", () => {
    const onChange = vi.fn();
    const onEmptyEnter = vi.fn();
    const { getByRole } = render(
      <ChipsInput
        value={["existing"]}
        onChange={onChange}
        normalize={(raw) => raw.trim().toLowerCase()}
        onEmptyEnter={onEmptyEnter}
      />,
    );
    const input = getByRole("textbox");

    // Type → Enter chips it; the input clears rather than committing.
    fireEvent.change(input, { target: { value: "  Quick " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith(["existing", "quick"]);
    expect(onEmptyEnter).not.toHaveBeenCalled();

    // Enter again on the now-empty input → commit hook fires (type → Enter →
    // Enter flow in the inline cell editor).
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onEmptyEnter).toHaveBeenCalledTimes(1);
  });
});

describe("ChipsInput chip warnings", () => {
  it("flags the whole chip and names the reason to assistive tech", () => {
    const { getByRole, getByText } = render(
      <ChipsInput
        value={["synthetic-brand", "M18"]}
        onChange={vi.fn()}
        chipWarning={(tag) =>
          tag === "synthetic-brand"
            ? "Restates the brand: Synthetic Brand"
            : undefined
        }
      />,
    );
    const flagged = getByText("synthetic-brand").closest("[title]");
    expect(flagged).toHaveAttribute(
      "title",
      "Restates the brand: Synthetic Brand",
    );
    expect(
      getByRole("button", { name: "Remove synthetic-brand" }),
    ).toHaveAccessibleDescription("Restates the brand: Synthetic Brand");
    expect(
      getByRole("button", { name: "Remove M18" }),
    ).not.toHaveAccessibleDescription();
  });
});
