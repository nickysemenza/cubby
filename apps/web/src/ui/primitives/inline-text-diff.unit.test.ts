import { describe, expect, it } from "vite-plus/test";

import { diffWords } from "./inline-text-diff.logic";

// Collapse segments back to the two source strings to prove the diff is lossless.
const reconstruct = (segs: { type: string; text: string }[]) => ({
  before: segs
    .filter((s) => s.type !== "add")
    .map((s) => s.text)
    .join(""),
  after: segs
    .filter((s) => s.type !== "remove")
    .map((s) => s.text)
    .join(""),
});

describe("diffWords", () => {
  it("keeps long activity notes lossless without a quadratic word comparison", () => {
    const before = Array.from({ length: 2_000 }, (_, i) => `previous${i}`).join(
      " ",
    );
    const after = Array.from({ length: 2_000 }, (_, i) => `updated${i}`).join(
      " ",
    );
    const segments = diffWords(before, after);
    expect(reconstruct(segments)).toEqual({ before, after });
    expect(segments).toEqual([
      { type: "remove", text: before },
      { type: "add", text: after },
    ]);
  });

  it("is lossless — segments reconstruct both inputs", () => {
    const before = "peeled, or large garlic clove";
    const after = "medium or large, peeled";
    const { before: b, after: a } = reconstruct(diffWords(before, after));
    expect(b).toBe(before);
    expect(a).toBe(after);
  });
});
