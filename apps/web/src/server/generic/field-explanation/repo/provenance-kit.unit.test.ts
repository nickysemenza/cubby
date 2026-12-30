import { describe, expect, it } from "vite-plus/test";

import {
  buildPartyShares,
  makeCandidate,
  makeFactRow,
  MAX_CANDIDATES_PER_FACT,
  summarizeShares,
} from "./provenance-kit";

const candidate = (
  seed: string,
  status: "won" | "fallback" | "blocked" | "unset",
) =>
  makeCandidate({
    idSeed: seed,
    layerKey: status === "won" ? "order" : "bank",
    sourceLabel: "Synthetic source",
    value: seed,
    status,
  });

describe("provenance kit", () => {
  it("stamps a candidate with its layer tier and an opaque id", () => {
    const won = candidate("synthetic-a", "won");
    expect(won).toMatchObject({ layerKey: "order", tier: "primary_evidence" });
    expect(won.id).toMatch(/^ev:cand:[0-9a-f]{12}$/);
    expect(candidate("synthetic-a", "won").id).toBe(won.id);
  });

  it("resolves a fact to its winner and bounds its candidates", () => {
    const row = makeFactRow({
      id: "synthetic",
      label: "Synthetic",
      effectiveValue: "a",
      candidates: [
        candidate("a", "fallback"),
        candidate("b", "won"),
        ...Array.from({ length: 10 }, (_, i) => candidate(`c${i}`, "fallback")),
      ],
    });
    expect(row).toMatchObject({
      state: "resolved",
      winningLayer: "order",
      winningTier: "primary_evidence",
    });
    expect(row.candidates).toHaveLength(MAX_CANDIDATES_PER_FACT);
    expect(
      makeFactRow({
        id: "blocked",
        label: "Blocked",
        effectiveValue: null,
        candidates: [candidate("x", "blocked")],
      }).state,
    ).toBe("blocked");
    expect(
      makeFactRow({
        id: "unset",
        label: "Unset",
        effectiveValue: null,
        candidates: [],
      }).state,
    ).toBe("unset");
  });

  it("derives winner and blocked state even past the displayed candidate cap", () => {
    const lateWinner = candidate("late-win", "won");
    const wonRow = makeFactRow({
      id: "late-winner",
      label: "Late winner",
      effectiveValue: "late-win",
      candidates: [
        ...Array.from({ length: MAX_CANDIDATES_PER_FACT }, (_, i) =>
          candidate(`f${i}`, "fallback"),
        ),
        lateWinner,
      ],
    });
    expect(wonRow).toMatchObject({
      state: "resolved",
      winningLayer: "order",
      winningTier: "primary_evidence",
    });
    expect(wonRow.candidates).toHaveLength(MAX_CANDIDATES_PER_FACT);
    expect(wonRow.candidates.at(-1)?.id).toBe(lateWinner.id);

    const lateBlocked = candidate("late-blocked", "blocked");
    const blockedRow = makeFactRow({
      id: "late-blocked",
      label: "Late blocked",
      effectiveValue: null,
      candidates: [
        ...Array.from({ length: MAX_CANDIDATES_PER_FACT }, (_, i) =>
          candidate(`b${i}`, "fallback"),
        ),
        lateBlocked,
      ],
    });
    expect(blockedRow.state).toBe("blocked");
    expect(blockedRow.candidates).toHaveLength(MAX_CANDIDATES_PER_FACT);
    expect(blockedRow.candidates.at(-1)?.id).toBe(lateBlocked.id);
  });

  it.each([1n, -1n])(
    "conserves a %s cent split across equal weights",
    (costMinor) => {
      const rows = [
        {
          partyShortcode: "LPT-B",
          partyName: "Synthetic B",
          weight: 1,
          costMinor,
        },
        {
          partyShortcode: "LPT-A",
          partyName: "Synthetic A",
          weight: 1,
          costMinor,
        },
      ];
      const shares = buildPartyShares(rows);
      expect(shares).toEqual(buildPartyShares([...rows].reverse()));
      expect(shares.map((share) => share.sharePercent)).toEqual([50, 50]);
      expect(
        shares.reduce((sum, share) => sum + (share.amountMinor ?? 0), 0),
      ).toBe(Number(costMinor));
    },
  );

  it("keeps a partly unpriced party total unknown", () => {
    const rows = [
      {
        expenseId: "one",
        partyShortcode: "LPT-A",
        partyName: "Synthetic A",
        weight: 1,
        costMinor: 100n,
      },
      {
        expenseId: "two",
        partyShortcode: "LPT-A",
        partyName: "Synthetic A",
        weight: 1,
        costMinor: null,
      },
    ];
    expect(buildPartyShares(rows)).toMatchObject([{ amountMinor: null }]);
  });

  it("weighs party shares within each expense before summing amounts", () => {
    const shares = buildPartyShares([
      {
        expenseId: "e1",
        partyShortcode: "LPT-A",
        partyName: "Synthetic A",
        weight: 1,
        costMinor: 3000n,
      },
      {
        expenseId: "e2",
        partyShortcode: "LPT-A",
        partyName: "Synthetic A",
        weight: 1,
        costMinor: 1000n,
      },
      {
        expenseId: "e2",
        partyShortcode: "LPT-B",
        partyName: "Synthetic B",
        weight: 1,
        costMinor: 1000n,
      },
    ]);
    expect(shares).toEqual([
      {
        partyRef: { entityKind: "ledgerParty", entityId: "LPT-A" },
        partyName: "Synthetic A",
        sharePercent: 87.5,
        amountMinor: 3500,
      },
      {
        partyRef: { entityKind: "ledgerParty", entityId: "LPT-B" },
        partyName: "Synthetic B",
        sharePercent: 12.5,
        amountMinor: 500,
      },
    ]);
    expect(summarizeShares(shares)).toBe("88% Synthetic A · 13% Synthetic B");
    expect(summarizeShares([])).toBe("Unrecorded");
  });
});
