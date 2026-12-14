import { describe, expect, it } from "vite-plus/test";

import { looksLikeShortcode } from "./shortcode-not-found-page";

describe("unknown addresses", () => {
  it.each(["widgets", "not-a-page", "transactions", "XYZ"])(
    "treats %s as an ordinary path",
    (value) => {
      expect(looksLikeShortcode(value)).toBe(false);
    },
  );
  it.each(["BAD-1234", "EXP-1ABC", "L-A3F2", "exp-", "PRD-???"])(
    "treats %s as a code",
    (value) => {
      expect(looksLikeShortcode(value)).toBe(true);
    },
  );
});
