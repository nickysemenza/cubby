import { describe, expect, it } from "vite-plus/test";

import {
  canSupersedeAutomatedBooking,
  fungibleMerchantKey,
  isDuplicateAttachAllowed,
  pickFungibleAttachCandidate,
  sourceAuthorityTier,
  type FungibleExistingTx,
  type FungibleIncomingRow,
} from "./fungible-dedup";

const row = (date: string, snapshotKey: string): FungibleIncomingRow => ({
  date,
  snapshotKey,
});

const tx = (
  id: string,
  date: string,
  bookedBySnapshots: string[] = [],
): FungibleExistingTx => ({ id, date, bookedBySnapshots });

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

describe("fungibleMerchantKey", () => {
  const key = fungibleMerchantKey;

  it("folds transit spellings across sources into one class", () => {
    const expected = "mta";
    expect(key(null, "NYCT PAYGO")).toBe(expected);
    expect(key(null, "APLPAY NYCT PAYGO")).toBe(expected);
    expect(key(null, "MTA*NYCT PAYGO")).toBe(expected);
    expect(key("Metropolitan Transportation Authority", null)).toBe(expected);
  });

  it("folds cross-source P2P memo formats for the same person while keeping distinct people apart", () => {
    expect(key("Robin Example", 'Robin Example "Noodle night"')).toBe(
      key("Venmo", "Noodle night from Robin Example"),
    );
    expect(key("Robin Example", 'Robin Example "Noodle night"')).not.toBe(
      key("Venmo", "Noodle night from Jordan Sample"),
    );
  });

  it("matches a raw descriptor to its cleaned name", () => {
    expect(key(null, "APLPAY MAPLE LANE CAFE 0042 SAN FRANCISCO CA")).toBe(
      key("Maple Lane Cafe", null),
    );
  });
});

describe("pickFungibleAttachCandidate", () => {
  it("creates a distinct charge when every candidate already holds the snapshot", () => {
    expect(
      pickFungibleAttachCandidate({
        incoming: row("2026-03-04", "copilot:1"),
        candidates: [
          tx("t-1", "2026-03-04", ["monarch:1", "copilot:1"]),
          tx("t-2", "2026-03-04", ["monarch:1", "copilot:1"]),
        ],
        windowDays: 3,
        sameSnapshotPeerCount: 0,
      }),
    ).toEqual({ kind: "create_distinct" });
  });

  it("attaches to the closest-dated, lowest-id identical candidate", () => {
    expect(
      pickFungibleAttachCandidate({
        incoming: row("2026-03-04", "copilot:1"),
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
        incoming: row("2026-03-04", "copilot:1"),
        candidates: [tx("t-1", "2026-03-01"), tx("t-2", "2026-03-05")],
        windowDays: 3,
        sameSnapshotPeerCount: 0,
      }),
    ).toEqual({ kind: "attach", existingTxId: "t-2" });
  });

  it("returns ambiguity when peers remain and candidate dates differ", () => {
    expect(
      pickFungibleAttachCandidate({
        incoming: row("2026-03-04", "copilot:1"),
        candidates: [tx("t-1", "2026-03-02"), tx("t-2", "2026-03-05")],
        windowDays: 3,
        sameSnapshotPeerCount: 1,
      }),
    ).toEqual({ kind: "ambiguous" });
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
