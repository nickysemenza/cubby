import { describe, expect, it } from "vite-plus/test";

import { parseQuickAdd } from "./quick-add";
import { parseCommandSearchScope } from "./search-scope";

describe("command input", () => {
  it("recognizes receipt only without arguments", () => {
    expect(parseQuickAdd("/receipt")).toEqual({ verb: "receipt" });
    expect(parseQuickAdd("/receipt tomatoes")).toBeNull();
  });

  it("does not create an amount draft from a decimal that overflows", () => {
    expect(parseQuickAdd(`add ${"9".repeat(400)} tomatoes`)).toBeNull();
  });

  it("leaves unknown inherited aliases as ordinary search text", () => {
    const query = "constructor: tomatoes";
    expect(parseCommandSearchScope(query)).toEqual({ entityKind: null, query });
  });
});
