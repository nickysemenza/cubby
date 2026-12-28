import { describe, expect, it } from "vite-plus/test";
import { isAdditiveForRecord } from "./field-provenance";

describe("isAdditiveForRecord", () => {
  it("allows direct fields and fields without provenance to total on a record", () => {
    expect(isAdditiveForRecord(undefined)).toBe(true);
    expect(
      isAdditiveForRecord({
        kind: "direct",
        sources: [{ relation: null }],
      }),
    ).toBe(true);
  });

  it("allows derived fields sourced only from the record's own columns", () => {
    expect(
      isAdditiveForRecord({
        kind: "derived",
        sources: [{ relation: null }],
      }),
    ).toBe(true);
  });

  it("forbids derived fields whose provenance traverses a relation", () => {
    expect(
      isAdditiveForRecord({
        kind: "derived",
        sources: [{ relation: "expenses" }],
      }),
    ).toBe(false);
  });
});
