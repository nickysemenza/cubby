import { describe, expect, it } from "vite-plus/test";

import { buildPrefixTsQuery } from "./search-lexical";

describe("lexical query terms", () => {
  it("keeps one-character terms as prefixes", () => {
    expect(buildPrefixTsQuery("q")).toBe("q:*");
    expect(buildPrefixTsQuery("q w")).toBe("q:* & w:*");
    expect(buildPrefixTsQuery("Q.Wren c")).toBe("q:* & wren:* & c:*");
  });
});
