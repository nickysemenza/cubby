import { describe, expect, it } from "vite-plus/test";

import { toggleInSet } from "./toggle-in-set";

describe("toggleInSet", () => {
  it("adds and removes without mutating the input", () => {
    const original: ReadonlySet<string> = new Set(["a"]);
    expect([...toggleInSet(original, "b")].sort()).toEqual(["a", "b"]);
    expect([...toggleInSet(original, "a")]).toEqual([]);
    expect([...original]).toEqual(["a"]);
  });
});
