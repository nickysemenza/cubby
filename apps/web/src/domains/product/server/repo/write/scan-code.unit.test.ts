import { describe, expect, it } from "vite-plus/test";

import { resolveProductScan, resolveScanCode } from "./scan-code";

describe("resolveScanCode", () => {
  it.each([
    [" prd-4k7m ", "PRD-4K7M", "product"],
    ["https://cubby.example.com/L-4K7M", "LOC-4K7M", "location"],
  ])("resolves the Cubby label %s", (raw, shortcode, type) => {
    expect(resolveScanCode(raw)).toEqual({
      ok: true,
      value: { kind: "shortcode", shortcode, type },
    });
  });

  it.each(["0-306-40615-2", "978-0-306-40615-7"])(
    "normalizes ISBN %s before generic EAN handling",
    (raw) => {
      expect(resolveScanCode(raw)).toEqual({
        ok: true,
        value: {
          kind: "product",
          code: { kind: "isbn", value: "09780306406157" },
        },
      });
    },
  );

  it.each(["012345678905", "12345670"])("accepts product barcode %s", (raw) => {
    expect(resolveScanCode(raw)).toEqual({
      ok: true,
      value: { kind: "product", code: { kind: "barcode", value: raw } },
    });
  });

  it("keeps a non-ISBN EAN-13 in the barcode lane", () => {
    expect(resolveScanCode("4006381333931")).toEqual({
      ok: true,
      value: {
        kind: "product",
        code: { kind: "barcode", value: "4006381333931" },
      },
    });
  });

  it("rejects empty, malformed, and non-Cubby URL inputs", () => {
    for (const raw of ["", "not a code", "https://example.com/page"]) {
      expect(resolveScanCode(raw)).toMatchObject({ ok: false });
    }
  });
});

describe("resolveProductScan", () => {
  it("accepts a printed Cubby product label", () => {
    expect(resolveProductScan("PRD-4K7M")).toEqual({
      ok: true,
      value: { kind: "product", value: "PRD-4K7M" },
    });
  });

  it.each([
    ["012345678905", { kind: "barcode", value: "012345678905" }],
    ["9780306406157", { kind: "isbn", value: "09780306406157" }],
  ])("accepts the external code %s", (raw, code) => {
    expect(resolveProductScan(raw)).toEqual({ ok: true, value: code });
  });

  it("rejects a non-stockable label with wrong-kind", () => {
    expect(resolveProductScan("RCP-4K7M")).toMatchObject({
      ok: false,
      reason: "wrong-kind",
    });
  });
});
