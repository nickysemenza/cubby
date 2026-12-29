import { expect, it } from "vite-plus/test";

import { computeBipartiteCopyMatches } from "./bipartite-dedup";
import {
  findTwinTransactionConvergenceActions,
  identityPairKey,
  type TwinTransactionCandidate,
} from "./finance-duplicate-convergence";

it("holds a statement copy when two complete exports disagree on the target set", () => {
  const entry = (
    source: string,
    occurrenceId: string,
    transactionId: string | null,
  ) => ({
    source,
    occurrenceId,
    transactionId,
    providerAmount: 230n,
    statementDate: "2026-01-01",
  });
  const unbooked = entry("a", "a1", null);
  const peers = [
    entry("a", "a2", null),
    entry("b", "b1", "tx-1"),
    entry("b", "b2", "tx-2"),
    entry("c", "c1", "tx-1"),
    entry("c", "c2", "tx-3"),
  ];
  expect(computeBipartiteCopyMatches(unbooked, peers)).toEqual({
    kind: "ambiguous",
  });
  expect(computeBipartiteCopyMatches(unbooked, peers.toReversed())).toEqual({
    kind: "ambiguous",
  });
});

const charge = (id: string, snapshot: string): TwinTransactionCandidate => ({
  id,
  shortcode: id,
  accountId: "checking",
  amountMinor: 230n,
  date: "2026-01-01",
  merchant: "Synthetic Transit",
  rawDescription: null,
  status: "posted",
  proofTier: "proven",
  createdAt: new Date("2026-01-01"),
  sourceRecords: [
    {
      source: "monarch",
      physicalImportId: snapshot,
      providerTransactionId: null,
      importBatchId: snapshot,
    },
  ],
  allocations: [],
});

it("pairs repeated charges one to one across complete snapshots", () => {
  expect(
    findTwinTransactionConvergenceActions({
      candidates: [
        charge("a1", "a"),
        charge("a2", "a"),
        charge("b1", "b"),
        charge("b2", "b"),
      ],
      distinctPairs: new Set(),
    }),
  ).toEqual([
    { kind: "auto_merge", keeperId: "a1", loserId: "b1" },
    { kind: "auto_merge", keeperId: "a2", loserId: "b2" },
  ]);
});

it("keeps copied charges apart when their losers have a distinct decision", () => {
  expect(
    findTwinTransactionConvergenceActions({
      candidates: [charge("a1", "a"), charge("b1", "b"), charge("c1", "c")],
      distinctPairs: new Set([
        identityPairKey("financialTransaction", "b1", "c1"),
      ]),
    }),
  ).toEqual([{ kind: "auto_merge", keeperId: "a1", loserId: "b1" }]);
});
