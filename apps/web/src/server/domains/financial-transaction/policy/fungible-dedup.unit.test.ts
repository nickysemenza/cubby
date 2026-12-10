import { describe, expect, it } from "vitest";

import {
  canSupersedeAutomatedBooking,
  checkCardinalityInvariant,
  fungibleEquivalenceKey,
  isDuplicateAttachAllowed,
  matchFungibleClass,
  pickFungibleAttachCandidate,
  sourceAuthorityTier,
  type FungibleExistingTx,
  type FungibleIncomingRow,
} from "./fungible-dedup";

const row = (
  id: string,
  date: string,
  snapshotKey: string,
  source = "copilot",
): FungibleIncomingRow => ({ id, date, snapshotKey, source });

const tx = (
  id: string,
  date: string,
  bookedBySnapshots: string[] = [],
  bookedBySources: string[] = [],
): FungibleExistingTx => ({ id, date, bookedBySnapshots, bookedBySources });

describe("sourceAuthorityTier", () => {
  it("ranks issuer exports over live sync over aggregator CSVs", () => {
    expect(sourceAuthorityTier({ source: "apple-card" })).toBe(3);
    expect(sourceAuthorityTier({ source: "apple_card" })).toBe(3);
    expect(sourceAuthorityTier({ source: "issuer-csv" })).toBe(3);
    expect(sourceAuthorityTier({ source: "pine-bank-statement" })).toBe(3);
    expect(sourceAuthorityTier({ source: "monarch", isLiveSync: true })).toBe(
      2,
    );
    expect(sourceAuthorityTier({ source: "monarch" })).toBe(1);
    expect(sourceAuthorityTier({ source: "copilot" })).toBe(1);
    expect(sourceAuthorityTier({ source: "mint", isLiveSync: true })).toBe(1);
  });
});

describe("canSupersedeAutomatedBooking", () => {
  it("never replaces a member's pin", () => {
    expect(
      canSupersedeAutomatedBooking({
        existingProofTier: "member_pinned",
        incomingProofTier: "member_pinned",
        existingSourceTier: 1,
        incomingSourceTier: 3,
      }),
    ).toBe(false);
  });

  it("lets a stronger proof tier win and a weaker one lose", () => {
    expect(
      canSupersedeAutomatedBooking({
        existingProofTier: "assumed",
        incomingProofTier: "inferred",
      }),
    ).toBe(true);
    expect(
      canSupersedeAutomatedBooking({
        existingProofTier: "proven",
        incomingProofTier: "inferred",
        existingSourceTier: 1,
        incomingSourceTier: 3,
      }),
    ).toBe(false);
  });

  it("at an equal tier needs a strictly more authoritative source", () => {
    const base = {
      existingProofTier: "proven",
      incomingProofTier: "proven",
    } as const;
    expect(
      canSupersedeAutomatedBooking({
        ...base,
        existingSourceTier: 1,
        incomingSourceTier: 3,
      }),
    ).toBe(true);
    expect(
      canSupersedeAutomatedBooking({
        ...base,
        existingSourceTier: 2,
        incomingSourceTier: 2,
      }),
    ).toBe(false);
    expect(canSupersedeAutomatedBooking(base)).toBe(false);
  });
});

describe("fungibleEquivalenceKey", () => {
  const key = (merchant: string | null, rawDescription: string | null) =>
    fungibleEquivalenceKey({
      accountId: "acc-1",
      amountMinor: -290n,
      merchant,
      rawDescription,
    });

  it("folds transit spellings across sources into one class", () => {
    const expected = "acc-1:-290:mta";
    expect(key(null, "NYCT PAYGO")).toBe(expected);
    expect(key(null, "APLPAY NYCT PAYGO")).toBe(expected);
    expect(key(null, "MTA*NYCT PAYGO")).toBe(expected);
    expect(key("Metropolitan Transportation Authority", null)).toBe(expected);
  });

  it("matches a raw descriptor to its cleaned name and keeps amount and account apart", () => {
    expect(key(null, "APLPAY MAPLE LANE CAFE 0042 SAN FRANCISCO CA")).toBe(
      key("Maple Lane Cafe", null),
    );
    expect(
      fungibleEquivalenceKey({
        accountId: "acc-1",
        amountMinor: 290n,
        merchant: "Maple Lane Cafe",
        rawDescription: null,
      }),
    ).not.toBe(key("Maple Lane Cafe", null));
  });
});

describe("matchFungibleClass", () => {
  it("attaches each snapshot's taps 1:1 and creates the extra tap", () => {
    // Monarch booked two $2.90 taps; Copilot lists three that day.
    const result = matchFungibleClass({
      existing: [
        tx("t-2", "2026-03-04", ["monarch:1"], ["monarch"]),
        tx("t-1", "2026-03-04", ["monarch:1"], ["monarch"]),
      ],
      incoming: [
        row("c-3", "2026-03-04", "copilot:1"),
        row("c-1", "2026-03-04", "copilot:1"),
        row("c-2", "2026-03-04", "copilot:1"),
      ],
      windowDays: 3,
    });
    expect(result.matches).toEqual([
      { incomingId: "c-1", existingTxId: "t-1" },
      { incomingId: "c-2", existingTxId: "t-2" },
    ]);
    expect(result.unmatchedIncomingIds).toEqual(["c-3"]);
  });

  it("never attaches a row to a transaction its own snapshot already books", () => {
    const result = matchFungibleClass({
      existing: [tx("t-1", "2026-03-04", ["copilot:1"], ["copilot"])],
      incoming: [row("c-2", "2026-03-04", "copilot:1")],
      windowDays: 3,
    });
    expect(result.matches).toEqual([]);
    expect(result.unmatchedIncomingIds).toEqual(["c-2"]);
  });

  it("finds the maximum matching where closest-first greedy would not", () => {
    // Closest-first pairs r-1 (03-05) with t-b (03-05), stranding t-a
    // (03-02) beyond r-2's window. The two-pointer walk pairs both.
    const result = matchFungibleClass({
      existing: [tx("t-a", "2026-03-02"), tx("t-b", "2026-03-05")],
      incoming: [
        row("r-1", "2026-03-05", "issuer:1", "apple-card"),
        row("r-2", "2026-03-08", "issuer:1", "apple-card"),
      ],
      windowDays: 3,
    });
    expect(result.matches).toEqual([
      { incomingId: "r-1", existingTxId: "t-a" },
      { incomingId: "r-2", existingTxId: "t-b" },
    ]);
    expect(result.unmatchedIncomingIds).toEqual([]);
  });

  it("leaves rows outside the window unmatched", () => {
    const result = matchFungibleClass({
      existing: [tx("t-1", "2026-03-01")],
      incoming: [row("r-1", "2026-03-09", "copilot:1")],
      windowDays: 3,
    });
    expect(result.matches).toEqual([]);
    expect(result.unmatchedIncomingIds).toEqual(["r-1"]);
  });

  it("folds the most authoritative snapshot first and lets later snapshots attach to rows it created", () => {
    const result = matchFungibleClass({
      existing: [],
      incoming: [
        row("m-1", "2026-03-04", "monarch:1", "monarch"),
        row("m-2", "2026-03-04", "monarch:1", "monarch"),
        row("a-1", "2026-03-04", "apple:1", "apple-card"),
      ],
      windowDays: 3,
    });
    // The Apple Card row creates the first charge; one Monarch row attaches
    // to it and the other is a second real charge.
    expect(result.matches).toEqual([
      { incomingId: "m-1", existingTxId: "a-1" },
    ]);
    expect(result.unmatchedIncomingIds).toEqual(["a-1", "m-2"]);
  });

  it("is deterministic under input order", () => {
    const incoming = [
      row("r-2", "2026-03-04", "copilot:1"),
      row("r-1", "2026-03-04", "copilot:1"),
    ];
    const existing = [tx("t-2", "2026-03-04"), tx("t-1", "2026-03-04")];
    const forward = matchFungibleClass({ incoming, existing, windowDays: 2 });
    const reversed = matchFungibleClass({
      incoming: [...incoming].reverse(),
      existing: [...existing].reverse(),
      windowDays: 2,
    });
    expect(reversed).toEqual(forward);
  });
});

describe("pickFungibleAttachCandidate", () => {
  it("creates a distinct charge when every candidate already holds the snapshot", () => {
    expect(
      pickFungibleAttachCandidate({
        incoming: row("c-3", "2026-03-04", "copilot:1"),
        candidates: [
          tx("t-1", "2026-03-04", ["monarch:1", "copilot:1"]),
          tx("t-2", "2026-03-04", ["monarch:1", "copilot:1"]),
        ],
        windowDays: 3,
        sameSnapshotPeerCount: 0,
      }),
    ).toEqual({ kind: "create_distinct" });
  });

  it("falls back to the source when the snapshot is unknown", () => {
    expect(
      pickFungibleAttachCandidate({
        incoming: row("c-3", "2026-03-04", "", "copilot"),
        candidates: [tx("t-1", "2026-03-04", [], ["monarch", "copilot"])],
        windowDays: 3,
        sameSnapshotPeerCount: 0,
      }),
    ).toEqual({ kind: "create_distinct" });
  });

  it("attaches to the closest-dated, lowest-id identical candidate", () => {
    expect(
      pickFungibleAttachCandidate({
        incoming: row("c-1", "2026-03-04", "copilot:1"),
        candidates: [
          tx("t-9", "2026-03-04", ["monarch:1"]),
          tx("t-3", "2026-03-04", ["monarch:1"]),
          tx("t-1", "2026-03-04", ["copilot:1"]),
        ],
        windowDays: 3,
        sameSnapshotPeerCount: 1,
      }),
    ).toEqual({ kind: "attach", existingTxId: "t-3" });
    expect(
      pickFungibleAttachCandidate({
        incoming: row("c-1", "2026-03-04", "copilot:1"),
        candidates: [tx("t-1", "2026-03-01"), tx("t-2", "2026-03-05")],
        windowDays: 3,
        sameSnapshotPeerCount: 0,
      }),
    ).toEqual({ kind: "attach", existingTxId: "t-2" });
  });

  it("defers to the class fold when peers remain and candidate dates differ", () => {
    expect(
      pickFungibleAttachCandidate({
        incoming: row("c-1", "2026-03-04", "copilot:1"),
        candidates: [tx("t-1", "2026-03-02"), tx("t-2", "2026-03-05")],
        windowDays: 3,
        sameSnapshotPeerCount: 1,
      }),
    ).toEqual({ kind: "ambiguous" });
  });
});

describe("checkCardinalityInvariant", () => {
  const snapshot = (
    snapshotKey: string,
    source: string,
    authorityTier: 1 | 2 | 3,
    count: number,
  ) => ({ snapshotKey, source, authorityTier, count });

  it("passes with no snapshot to check against", () => {
    expect(
      checkCardinalityInvariant({
        classKey: "k",
        snapshotCounts: [],
        ledgerCount: 4,
      }),
    ).toEqual({ ok: true });
  });

  it("bounds aggregator-only classes by [max, sum]", () => {
    const snapshotCounts = [
      snapshot("monarch:1", "monarch", 1, 2),
      snapshot("copilot:1", "copilot", 1, 3),
    ];
    for (const ledgerCount of [3, 4, 5]) {
      expect(
        checkCardinalityInvariant({
          classKey: "k",
          snapshotCounts,
          ledgerCount,
        }),
      ).toEqual({ ok: true });
    }
    expect(
      checkCardinalityInvariant({
        classKey: "k",
        snapshotCounts,
        ledgerCount: 2,
      }),
    ).toMatchObject({
      ok: false,
      reason: "under_count",
      minExpected: 3,
      maxExpected: 5,
    });
    expect(
      checkCardinalityInvariant({
        classKey: "k",
        snapshotCounts,
        ledgerCount: 6,
      }),
    ).toMatchObject({ ok: false, reason: "over_count" });
  });

  it("holds the ledger to the issuer's count exactly", () => {
    const snapshotCounts = [
      snapshot("apple:1", "apple-card", 3, 2),
      snapshot("monarch:1", "monarch", 1, 3),
    ];
    expect(
      checkCardinalityInvariant({
        classKey: "k",
        snapshotCounts,
        ledgerCount: 2,
      }),
    ).toEqual({ ok: true });
    const over = checkCardinalityInvariant({
      classKey: "k",
      snapshotCounts,
      ledgerCount: 3,
    });
    expect(over).toMatchObject({
      ok: false,
      reason: "over_count",
      minExpected: 2,
      maxExpected: 2,
      ledgerCount: 3,
    });
    expect(
      checkCardinalityInvariant({
        classKey: "k",
        snapshotCounts,
        ledgerCount: 1,
      }),
    ).toMatchObject({ ok: false, reason: "under_count" });
  });
});

describe("isDuplicateAttachAllowed", () => {
  it("allows a confident cross-source attach of a rare amount at any size", () => {
    expect(
      isDuplicateAttachAllowed({
        confidence: 0.9,
        sameAmountCountOnAccountIn30d: 1,
        sameMerchantAndAmount: false,
        crossSource: true,
      }),
    ).toBe(true);
    expect(
      isDuplicateAttachAllowed({
        confidence: 0.85,
        sameAmountCountOnAccountIn30d: 7,
        sameMerchantAndAmount: true,
        crossSource: true,
      }),
    ).toBe(true);
  });

  it("refuses low confidence, same-source and common unmatched amounts", () => {
    const base = {
      confidence: 0.95,
      sameAmountCountOnAccountIn30d: 1,
      sameMerchantAndAmount: true,
      crossSource: true,
    };
    expect(isDuplicateAttachAllowed({ ...base, confidence: 0.84 })).toBe(false);
    expect(isDuplicateAttachAllowed({ ...base, crossSource: false })).toBe(
      false,
    );
    expect(
      isDuplicateAttachAllowed({
        ...base,
        sameAmountCountOnAccountIn30d: 3,
        sameMerchantAndAmount: false,
      }),
    ).toBe(false);
  });
});
