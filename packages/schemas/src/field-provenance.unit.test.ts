import { describe, expect, it } from "vite-plus/test";
import { isAdditiveForRecord } from "./field-provenance";

describe("isAdditiveForRecord", () => {
  it("allows direct fields and fields without provenance to total on a record", () => {
    expect(isAdditiveForRecord(undefined)).toBe(true);
    expect(
      isAdditiveForRecord({
        kind: "direct",
        table: "expenses",
        column: "cost",
      }),
    ).toBe(true);
  });

  it("allows derived fields sourced only from the record's own columns", () => {
    expect(
      isAdditiveForRecord({
        kind: "derived",
        formula: "subtotal + tax",
        sources: [
          { relation: null, table: "purchases", column: "subtotal" },
          { relation: null, table: "purchases", column: "tax" },
        ],
      }),
    ).toBe(true);
  });

  it("forbids derived fields whose provenance traverses a relation", () => {
    expect(
      isAdditiveForRecord({
        kind: "derived",
        formula: "sum(expenses.cost)",
        sources: [{ relation: "expenses", table: "expenses", column: "cost" }],
      }),
    ).toBe(false);
  });
});
