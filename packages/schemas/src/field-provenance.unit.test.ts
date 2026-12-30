import { describe, expect, it } from "vite-plus/test";
import { isAdditiveForRecord, moneySummaryForField } from "./field-provenance";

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

describe("moneySummaryForField", () => {
  it("honors explicit summary declarations over provenance defaults", () => {
    expect(moneySummaryForField(undefined, "avg")).toBe("avg");
    expect(moneySummaryForField(undefined, "none")).toBe("none");
    expect(
      moneySummaryForField(
        { kind: "derived", sources: [{ relation: "expenses" }] },
        "avg",
      ),
    ).toBe("avg");
  });

  it("falls back to sum for own fields and none for relation-derived rollups", () => {
    expect(moneySummaryForField(undefined)).toBe("sum");
    expect(
      moneySummaryForField({
        kind: "derived",
        sources: [{ relation: "expenses" }],
      }),
    ).toBe("none");
  });
});
