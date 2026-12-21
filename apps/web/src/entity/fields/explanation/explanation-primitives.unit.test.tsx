import { render } from "@testing-library/react";
import { expect, it } from "vite-plus/test";

import {
  AllocationShareFacts,
  allocationShareOf,
} from "./explanation-primitives";

it("calls a suggested share a suggestion rather than incomplete", () => {
  const text = (suggested?: boolean) => {
    const share = allocationShareOf({
      label: "Category share",
      entity: null,
      value: {
        amount: 6,
        basis: "positive",
        incomplete: true,
        ...(suggested && { suggested }),
      },
    });
    if (!share) throw new Error("Expected an allocation share");
    const { container, unmount } = render(<AllocationShareFacts {...share} />);
    const shown = container.textContent;
    unmount();
    return shown;
  };
  expect(text(true)).toBe("$6· PositiveAI suggestion");
  expect(text()).toBe("$6· PositiveIncomplete");
});
