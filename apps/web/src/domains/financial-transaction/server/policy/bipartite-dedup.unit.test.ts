import { describe, expect, it } from "vite-plus/test";

import {
  computeBipartiteCopyMatches,
  isZeroAmountStatementRow,
  normalizeRawVsCleanDescriptor,
  type BipartiteCopy,
} from "./bipartite-dedup";

const tap = (
  occurrenceId: string,
  source: string,
  transactionId: string | null = null,
  overrides: Partial<BipartiteCopy> = {},
): BipartiteCopy => ({
  occurrenceId,
  source,
  statementDate: "2026-03-04",
  providerAmount: 290n,
  transactionId,
  ...overrides,
});

describe("isZeroAmountStatementRow", () => {
  it("is true only for a $0.00 row", () => {
    expect(isZeroAmountStatementRow(0n)).toBe(true);
    expect(isZeroAmountStatementRow(1n)).toBe(false);
    expect(isZeroAmountStatementRow(-1n)).toBe(false);
  });
});

describe("normalizeRawVsCleanDescriptor", () => {
  it("matches a raw wallet descriptor to an aggregator's cleaned name", () => {
    const raw = normalizeRawVsCleanDescriptor(
      "APLPAY MAPLE LANE CAFE 0042 415-555-0100 SAN FRANCISCO CA",
    );
    expect(raw).toBe("maple lane cafe");
    expect(normalizeRawVsCleanDescriptor("Maple Lane Cafe")).toBe(raw);
  });

  it("folds processor prefixes and punctuation", () => {
    expect(normalizeRawVsCleanDescriptor("SQ *ORCHARD'S BAKERY #12")).toBe(
      normalizeRawVsCleanDescriptor("Orchard's Bakery"),
    );
  });

  it("drops a ticket number glued to the city before stripping `CITY ST`", () => {
    expect(
      normalizeRawVsCleanDescriptor("ACME AIR 0123456789012SEATTLE WA"),
    ).toBe(normalizeRawVsCleanDescriptor("Acme Air"));
    expect(normalizeRawVsCleanDescriptor("7-ELEVEN 12345 SPRINGFIELD IL")).toBe(
      "7 eleven",
    );
  });

  it("is empty when fewer than three letters remain", () => {
    expect(normalizeRawVsCleanDescriptor("APLPAY 12345")).toBe("");
    expect(normalizeRawVsCleanDescriptor("")).toBe("");
  });
});

describe("computeBipartiteCopyMatches", () => {
  it("pairs two same-day taps in one export with two booked taps in another", () => {
    const rows = [
      tap("occ-a2", "export-a"),
      tap("occ-b1", "export-b", "tx-1"),
      tap("occ-b2", "export-b", "tx-2"),
    ];
    const first = computeBipartiteCopyMatches(tap("occ-a1", "export-a"), rows);
    expect(first).toEqual({
      kind: "matched",
      transactionId: "tx-1",
      pairs: [
        { occurrenceId: "occ-a1", transactionId: "tx-1" },
        { occurrenceId: "occ-a2", transactionId: "tx-2" },
      ],
    });
    const second = computeBipartiteCopyMatches(tap("occ-a2", "export-a"), [
      tap("occ-a1", "export-a"),
      tap("occ-b1", "export-b", "tx-1"),
      tap("occ-b2", "export-b", "tx-2"),
    ]);
    expect(second).toMatchObject({ kind: "matched", transactionId: "tx-2" });
  });

  it("pairs the remaining tap after its sibling already attached", () => {
    const result = computeBipartiteCopyMatches(tap("occ-a2", "export-a"), [
      tap("occ-a1", "export-a", "tx-2"),
      tap("occ-b1", "export-b", "tx-1"),
      tap("occ-b2", "export-b", "tx-2"),
    ]);
    expect(result).toMatchObject({ kind: "matched", transactionId: "tx-1" });
  });

  it("is ambiguous when the exports list different counts", () => {
    expect(
      computeBipartiteCopyMatches(tap("occ-a1", "export-a"), [
        tap("occ-a2", "export-a"),
        tap("occ-b1", "export-b", "tx-1"),
        tap("occ-b2", "export-b", "tx-2"),
        tap("occ-b3", "export-b", "tx-3"),
      ]),
    ).toEqual({ kind: "ambiguous" });
  });

  it("is ambiguous when no other export books each tap separately", () => {
    expect(
      computeBipartiteCopyMatches(tap("occ-a1", "export-a"), [
        tap("occ-a2", "export-a"),
        tap("occ-b1", "export-b", "tx-1"),
        tap("occ-b2", "export-b", "tx-1"),
      ]),
    ).toEqual({ kind: "ambiguous" });
  });

  it("leaves a lone charge per export and other days or amounts alone", () => {
    expect(
      computeBipartiteCopyMatches(tap("occ-a1", "export-a"), [
        tap("occ-b1", "export-b", "tx-1"),
        tap("occ-a2", "export-a", null, { statementDate: "2026-03-05" }),
        tap("occ-a3", "export-a", null, { providerAmount: 580n }),
      ]),
    ).toEqual({ kind: "none" });
  });
});
