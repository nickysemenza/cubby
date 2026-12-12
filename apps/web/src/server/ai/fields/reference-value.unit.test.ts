/** Synthetic Entity ids: a merged-away reference is written as its survivor. */
import { describe, expect, it } from "vite-plus/test";

import { liveReferenceValue } from "~/server/ai/fields/reference-value";

const merged = "00000000-0000-4000-8000-000000000001";
const survivor = "00000000-0000-4000-8000-000000000002";
const deleted = "00000000-0000-4000-8000-000000000003";
const resolve = (_entity: string, ref: string) =>
  ref === merged || ref === survivor ? survivor : ref === deleted ? null : ref;

describe("liveReferenceValue", () => {
  it("follows a merge to the surviving record", () => {
    expect(liveReferenceValue(merged, "ingredient", resolve, null)).toBe(
      survivor,
    );
  });

  it("refuses to write a record that no longer exists", () => {
    expect(
      liveReferenceValue(deleted, "ingredient", resolve, null),
    ).toBeUndefined();
    expect(
      liveReferenceValue([survivor, deleted], "ingredient", resolve, null),
    ).toBeUndefined();
  });

  it("collapses list entries that merged into one record", () => {
    expect(
      liveReferenceValue([merged, survivor], "ingredient", resolve, null),
    ).toEqual([survivor]);
  });

  it("passes blank and undecided values through", () => {
    expect(liveReferenceValue(null, "ingredient", resolve, null)).toBeNull();
    expect(
      liveReferenceValue("unknown", "ingredient", () => null, "unknown"),
    ).toBe("unknown");
  });
});
