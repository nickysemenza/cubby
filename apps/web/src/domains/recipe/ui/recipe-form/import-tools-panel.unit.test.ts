import { expect, it } from "vite-plus/test";

import { describePastedHtml } from "./import-tools-panel";

it("uses the UTF-8 threshold for the compact HTML summary", () => {
  expect(describePastedHtml("é".repeat(2047)).compact).toBe(false);
  expect(describePastedHtml("é".repeat(2048))).toEqual({
    size: "4 KB",
    compact: true,
  });
});
