import { describe, expect, it } from "vite-plus/test";

import {
  computeEvidencePageSummary,
  isRightAlignedEvidenceField,
  selectEvidenceColumns,
  stepEvidenceRowIndex,
  type EvidenceFieldCandidate,
} from "./plot-evidence-inspector-model";

function field(
  overrides: Partial<EvidenceFieldCandidate> & { key: string; label: string },
): EvidenceFieldCandidate {
  return {
    kind: "text",
    reference: null,
    display: { list: true },
    ...overrides,
  };
}

describe("plot-evidence-inspector-model", () => {
  it("selects up to maxColumns high-signal typed fields and skips identity/prose/hidden", () => {
    const fields: EvidenceFieldCandidate[] = [
      field({ key: "id", label: "ID", kind: "identifier" }),
      field({ key: "name", label: "Name", kind: "text" }),
      field({
        key: "notes",
        label: "Notes",
        kind: "text",
        display: { list: true, multiline: true },
      }),
      field({
        key: "rawJson",
        label: "Payload",
        kind: "json",
      }),
      field({
        key: "hiddenField",
        label: "Hidden",
        kind: "date",
        display: { list: true, listHidden: true },
      }),
      field({ key: "status", label: "Status", kind: "enum" }),
      field({
        key: "vendorId",
        label: "Merchant",
        kind: "text",
        reference: { entity: "vendor" },
      }),
      field({ key: "amountCents", label: "Amount", kind: "number" }),
      field({ key: "date", label: "Date", kind: "date" }),
      field({ key: "extraFlag", label: "Flag", kind: "boolean" }),
    ];

    const selected = selectEvidenceColumns(fields, { maxColumns: 4 });
    expect(selected.map((f) => f.key)).toEqual([
      "date",
      "amountCents",
      "vendorId",
      "status",
    ]);
  });

  it("honors explicit listOrder before type priority", () => {
    const fields: EvidenceFieldCandidate[] = [
      field({
        key: "date",
        label: "Date",
        kind: "date",
        display: { list: true, listOrder: 2 },
      }),
      field({
        key: "carrier",
        label: "Carrier",
        kind: "enum",
        display: { list: true, listOrder: 1 },
      }),
    ];

    const selected = selectEvidenceColumns(fields, { maxColumns: 2 });
    expect(selected.map((f) => f.key)).toEqual(["carrier", "date"]);
  });

  it("aligns numeric and currency fields right", () => {
    expect(
      isRightAlignedEvidenceField({ kind: "number", display: { list: true } }),
    ).toBe(true);
    expect(
      isRightAlignedEvidenceField({
        kind: "text",
        display: { list: true, format: "currency" },
      }),
    ).toBe(true);
    expect(
      isRightAlignedEvidenceField({ kind: "date", display: { list: true } }),
    ).toBe(false);
  });

  it("computes pagination bounds for known and unknown totals", () => {
    expect(
      computeEvidencePageSummary({
        pageIndex: 0,
        pageSize: 20,
        itemCount: 20,
        totalCount: 55,
      }),
    ).toEqual({
      pageIndex: 0,
      pageCount: 3,
      start: 1,
      end: 20,
      hasPrev: false,
      hasNext: true,
    });

    expect(
      computeEvidencePageSummary({
        pageIndex: 2,
        pageSize: 20,
        itemCount: 15,
        totalCount: 55,
      }),
    ).toEqual({
      pageIndex: 2,
      pageCount: 3,
      start: 41,
      end: 55,
      hasPrev: true,
      hasNext: false,
    });

    expect(
      computeEvidencePageSummary({
        pageIndex: 0,
        pageSize: 20,
        itemCount: 0,
        totalCount: 0,
      }),
    ).toEqual({
      pageIndex: 0,
      pageCount: 1,
      start: 0,
      end: 0,
      hasPrev: false,
      hasNext: false,
    });
  });

  it("steps keyboard active row index safely within bounds", () => {
    expect(stepEvidenceRowIndex(null, 1, 5)).toBe(0);
    expect(stepEvidenceRowIndex(null, -1, 5)).toBe(4);
    expect(stepEvidenceRowIndex(0, -1, 5)).toBe(0);
    expect(stepEvidenceRowIndex(4, 1, 5)).toBe(4);
    expect(stepEvidenceRowIndex(2, 1, 5)).toBe(3);
    expect(stepEvidenceRowIndex(0, 1, 0)).toBeNull();
  });
});
