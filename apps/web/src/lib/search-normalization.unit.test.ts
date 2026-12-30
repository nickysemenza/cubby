import { expect, it } from "vite-plus/test";

import { normalizeSearchText } from "./search-normalization";

it("lowercases one character at a time, like the stored tags", () => {
  expect(normalizeSearchText("  İSTANBUL \n Tea ")).toBe("istanbul tea");
  expect(normalizeSearchText("ΟΔΟΣ")).toBe("οδοσ");
  expect(normalizeSearchText("CRÈME")).toBe("crème");
});
