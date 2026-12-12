import { describe, expect, it } from "vite-plus/test";

import {
  pendingPostedPair,
  tipEvidence,
  tipRevisionDelta,
  type RevisionObservation,
  type TipEvidenceLine,
} from "./financial-revision-policy";

describe("tipRevisionDelta", () => {
  it("accepts a positive delta up to exactly 35% in minor units", () => {
    expect(tipRevisionDelta(4000n, 5400n)).toEqual({ ok: true, delta: 1400n });
    expect(tipRevisionDelta(4000n, 4001n)).toEqual({ ok: true, delta: 1n });
  });

  it("rejects one cent over the ceiling without rounding", () => {
    expect(tipRevisionDelta(4000n, 5401n).ok).toBe(false);
    // 35% of 333 is 116.55: 116 passes, 117 does not.
    expect(tipRevisionDelta(333n, 449n).ok).toBe(true);
    expect(tipRevisionDelta(333n, 450n).ok).toBe(false);
  });

  it("rejects zero, negative and credit originals", () => {
    expect(tipRevisionDelta(4000n, 4000n).ok).toBe(false);
    expect(tipRevisionDelta(4000n, 3999n).ok).toBe(false);
    expect(tipRevisionDelta(0n, 100n).ok).toBe(false);
    expect(tipRevisionDelta(-4000n, -3000n).ok).toBe(false);
  });
});

const observation = (
  overrides: Partial<RevisionObservation> & Pick<RevisionObservation, "id">,
): RevisionObservation => ({
  providerStatus: "pending",
  providerTransactionId: "synthetic-provider-1",
  providerAccountId: "synthetic-account",
  accountDescriptor: "Synthetic card",
  amount: 4000n,
  createdAt: new Date("2026-01-15T00:00:00Z"),
  ...overrides,
});
const pending = observation({ id: "pending" });
const posted = observation({
  id: "posted",
  providerStatus: "posted",
  amount: 4800n,
  createdAt: new Date("2026-01-17T00:00:00Z"),
});
const occurrence = {
  id: "pending",
  identityKind: "provider",
  reviewState: "revision_order_unknown",
  currentObservationId: null,
  withdrawnAt: null,
};

describe("pendingPostedPair", () => {
  it("pairs one pending and one later posted row of one provider transaction", () => {
    const pair = pendingPostedPair(occurrence, [pending, posted], 4000n);
    expect(pair).toMatchObject({ ok: true, pending, posted });
  });

  it("accepts a ready occurrence whose head is either row", () => {
    for (const head of ["pending", "posted"])
      expect(
        pendingPostedPair(
          { ...occurrence, reviewState: "ready", currentObservationId: head },
          [pending, posted],
          4000n,
        ).ok,
      ).toBe(true);
  });

  it.each([
    [
      "positioned identity",
      { ...occurrence, identityKind: "positioned" },
      [pending, posted],
      4000n,
    ],
    [
      "withdrawn",
      { ...occurrence, withdrawnAt: new Date() },
      [pending, posted],
      4000n,
    ],
    [
      "identity conflict",
      { ...occurrence, reviewState: "identity_conflict" },
      [pending, posted],
      4000n,
    ],
    [
      "two posted rows",
      occurrence,
      [pending, posted, { ...posted, id: "posted-2" }],
      4000n,
    ],
    ["no posted row", occurrence, [pending], 4000n],
    ["accepted amount drifted", occurrence, [pending, posted], 4100n],
    [
      "different provider ids",
      occurrence,
      [pending, { ...posted, providerTransactionId: "other" }],
      4000n,
    ],
    [
      "missing provider id",
      occurrence,
      [
        { ...pending, providerTransactionId: null },
        { ...posted, providerTransactionId: null },
      ],
      4000n,
    ],
    [
      "different account",
      occurrence,
      [pending, { ...posted, providerAccountId: "other" }],
      4000n,
    ],
    [
      "different descriptor",
      occurrence,
      [pending, { ...posted, accountDescriptor: "Other card" }],
      4000n,
    ],
    [
      "posted observed first",
      occurrence,
      [pending, { ...posted, createdAt: pending.createdAt }],
      4000n,
    ],
    [
      "unrelated head",
      {
        ...occurrence,
        reviewState: "ready",
        currentObservationId: "elsewhere",
      },
      [pending, posted],
      4000n,
    ],
  ] as const)("refuses %s", (_label, owner, rows, accepted) => {
    expect(pendingPostedPair(owner, rows, accepted).ok).toBe(false);
  });
});

const line = (overrides: Partial<TipEvidenceLine>): TipEvidenceLine => ({
  code: "EXP-AAAA",
  lineKind: "principal",
  economicRole: "vendor",
  costMinor: 4000n,
  future: false,
  foreign: false,
  ...overrides,
});
const receipt = {
  id: "receipt-1",
  currency: "USD",
  printedGrandTotalMinor: 4800n,
  tipMinor: 800n,
};

describe("tipEvidence", () => {
  it("proves a receipt tip and asks for one tip line", () => {
    expect(
      tipEvidence({
        originalMinor: 4000n,
        revisedMinor: 4800n,
        lines: [line({})],
        receipts: [receipt, { ...receipt, id: "receipt-0" }],
      }),
    ).toEqual({
      ok: true,
      evidence: {
        kind: "receipt",
        observationId: "receipt-0",
        tipMinor: 800n,
        printedGrandTotalMinor: 4800n,
      },
      tipLine: "create",
    });
  });

  it("proves existing tip lines that close the posted total", () => {
    expect(
      tipEvidence({
        originalMinor: 4000n,
        revisedMinor: 4800n,
        lines: [
          line({ costMinor: 4000n }),
          line({ code: "EXP-TIP2", lineKind: "tip", costMinor: 300n }),
          line({ code: "EXP-TIP1", lineKind: "tip", costMinor: 500n }),
        ],
        receipts: [],
      }),
    ).toEqual({
      ok: true,
      evidence: {
        kind: "tip_lines",
        expenseCodes: ["EXP-TIP1", "EXP-TIP2"],
        tipMinor: 800n,
      },
      tipLine: "existing",
    });
  });

  it.each([
    [
      "a zero-tip receipt contradicts itemized tips",
      [line({}), line({ code: "EXP-TIP1", lineKind: "tip", costMinor: 800n })],
      [{ ...receipt, tipMinor: 0n, printedGrandTotalMinor: 4000n }],
    ],
    ["no receipt", [line({})], []],
    ["receipt tip off by a cent", [line({})], [{ ...receipt, tipMinor: 799n }]],
    [
      "receipt total disagrees",
      [line({})],
      [{ ...receipt, printedGrandTotalMinor: 4801n }],
    ],
    [
      "conflicting receipts",
      [line({})],
      [
        receipt,
        { ...receipt, id: "r2", printedGrandTotalMinor: 4000n, tipMinor: null },
      ],
    ],
    ["foreign receipt", [line({})], [{ ...receipt, currency: "EUR" }]],
    ["lines do not total pending", [line({ costMinor: 3900n })], [receipt]],
    ["unpriced line", [line({ costMinor: null })], [receipt]],
    ["foreign line", [line({ foreign: true })], [receipt]],
    [
      "reimbursement line",
      [line({ economicRole: "reimbursement" })],
      [receipt],
    ],
    [
      "tip lines short of delta",
      [line({}), line({ lineKind: "tip", costMinor: 700n })],
      [],
    ],
    ["no lines", [], [receipt]],
  ] as const)("refuses %s", (_label, lines, receipts) => {
    expect(
      tipEvidence({
        originalMinor: 4000n,
        revisedMinor: 4800n,
        lines,
        receipts,
      }).ok,
    ).toBe(false);
  });
});
