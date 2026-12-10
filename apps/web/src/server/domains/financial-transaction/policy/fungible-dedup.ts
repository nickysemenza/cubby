import { plainDateDaysBetween } from "~/lib/household-date";

import { normalizeRawVsCleanDescriptor } from "./bipartite-dedup";

/**
 * How firmly a booking is known, weakest first: `assumed` (best guess while
 * a fact is missing), `inferred` (rule or AI), `proven` (deterministic or
 * cross-table proof, or issuer authority), `member_pinned` (set by a member).
 */
export type ProofTier = "member_pinned" | "proven" | "inferred" | "assumed";

const PROOF_TIER_RANK: Record<ProofTier, number> = {
  assumed: 1,
  inferred: 2,
  proven: 3,
  member_pinned: 4,
};

/**
 * How authoritative a statement source is: `3` an issuer-native export (the
 * card or bank's own CSV or statement), `2` a live aggregator sync, `1` a
 * historical aggregator CSV (Monarch, Copilot or Mint export).
 */
export type SourceAuthorityTier = 1 | 2 | 3;

const ISSUER_NATIVE_SOURCES = new Set(["apple-card", "bank-pdf", "bank-csv"]);

/** The authority of one statement source; unknown sources rank lowest. */
export function sourceAuthorityTier(input: {
  source: string;
  isLiveSync?: boolean;
}): SourceAuthorityTier {
  const source = input.source.trim().toLowerCase().replaceAll("_", "-");
  if (
    ISSUER_NATIVE_SOURCES.has(source) ||
    source.startsWith("issuer-") ||
    source.endsWith("-statement")
  ) {
    return 3;
  }
  if (source === "monarch" && input.isLiveSync === true) return 2;
  return 1;
}

/**
 * Whether automation may replace an existing booking with an incoming one.
 * A member's pin is never replaced. A stronger proof tier always wins; at an
 * equal tier only a strictly more authoritative source does (an issuer export
 * refining an aggregator's booking), so equal evidence never churns.
 */
export function canSupersedeAutomatedBooking(input: {
  existingProofTier: ProofTier;
  incomingProofTier: ProofTier;
  existingSourceTier?: SourceAuthorityTier;
  incomingSourceTier?: SourceAuthorityTier;
}): boolean {
  if (input.existingProofTier === "member_pinned") return false;
  const existing = PROOF_TIER_RANK[input.existingProofTier];
  const incoming = PROOF_TIER_RANK[input.incomingProofTier];
  if (incoming !== existing) return incoming > existing;
  return (
    input.existingSourceTier !== undefined &&
    input.incomingSourceTier !== undefined &&
    input.incomingSourceTier > input.existingSourceTier
  );
}

/**
 * Merchant spellings one payee prints under different sources. Matched
 * against the normalized descriptor, whole.
 */
const MERCHANT_ALIASES: readonly (readonly [RegExp, string])[] = [
  [
    /^(?:mta(?: nyct)?(?: paygo)?|nyct(?: paygo)?|metropolitan transportation authority|omny)$/u,
    "mta",
  ],
];

/** The normalized merchant a fungible class keys on. */
export function fungibleMerchantKey(
  merchant: string | null,
  rawDescription: string | null,
): string {
  const normalized =
    (merchant ? normalizeRawVsCleanDescriptor(merchant) : "") ||
    (rawDescription ? normalizeRawVsCleanDescriptor(rawDescription) : "");
  return (
    MERCHANT_ALIASES.find(([pattern]) => pattern.test(normalized))?.[1] ??
    normalized
  );
}

/**
 * The equivalence class `K = (account, signed amount, merchant)` of a charge.
 * Members of one class are interchangeable: nothing but their dates tells
 * them apart, so they pair by count and date, never by a member's choice.
 * The cleaned merchant name is preferred over the raw descriptor, and both
 * fold through `normalizeRawVsCleanDescriptor` plus the alias table, so
 * `APLPAY NYCT PAYGO` and `Metropolitan Transportation Authority` share a key.
 */
export function fungibleEquivalenceKey(input: {
  accountId: string;
  amountMinor: bigint;
  merchant: string | null;
  rawDescription: string | null;
}): string {
  return `${input.accountId}:${input.amountMinor.toString()}:${fungibleMerchantKey(input.merchant, input.rawDescription)}`;
}

/** One statement row of a fungible class, from one snapshot (import). */
export type FungibleIncomingRow = {
  id: string;
  date: string;
  /** The import that listed the row (`physicalImportId`, else batch or source). */
  snapshotKey: string;
  source: string;
};

/** One ledger transaction of a fungible class and the rows it already books. */
export type FungibleExistingTx = {
  id: string;
  date: string;
  bookedBySnapshots: readonly string[];
  bookedBySources: readonly string[];
};

const byDateThenId = (
  left: { date: string; id: string },
  right: { date: string; id: string },
) =>
  left.date < right.date
    ? -1
    : left.date > right.date
      ? 1
      : left.id < right.id
        ? -1
        : left.id > right.id
          ? 1
          : 0;

/**
 * Maximum-cardinality matching of one snapshot's rows to the class's ledger
 * transactions, each pair at most `windowDays` apart. Both sides sorted by
 * `(date, id)`, a two-pointer walk is exact for equal-radius windows on a
 * line: a transaction too early for the current row is too early for every
 * later row, and a row with no transaction in reach can match none, so the
 * greedy earliest pairing is never beaten.
 */
function twoPointerMatch<
  R extends { date: string },
  T extends { date: string },
>(
  rows: readonly R[],
  txs: readonly T[],
  windowDays: number,
): { pairs: Array<[R, T]>; unmatched: R[] } {
  const pairs: Array<[R, T]> = [];
  const unmatched: R[] = [];
  let txIndex = 0;
  for (const row of rows) {
    while (
      txIndex < txs.length &&
      plainDateDaysBetween(txs[txIndex]!.date, row.date) > windowDays
    ) {
      txIndex += 1;
    }
    const tx = txs[txIndex];
    if (tx && plainDateDaysBetween(row.date, tx.date) <= windowDays) {
      pairs.push([row, tx]);
      txIndex += 1;
    } else {
      unmatched.push(row);
    }
  }
  return { pairs, unmatched };
}

/**
 * Folds every snapshot of one fungible class into the ledger. Rows of one
 * snapshot are distinct real charges, so no transaction takes two rows of a
 * snapshot, nor a row of a snapshot it already books. Snapshots fold most
 * authoritative first, then by key; within one, `twoPointerMatch` pairs rows
 * with the transactions not yet carrying that snapshot. An unmatched row is a
 * new charge: it lists in `unmatchedIncomingIds` and joins the ledger for the
 * snapshots folded after it, so a later match's `existingTxId` may be that
 * row's id, naming the transaction the row creates.
 */
export function matchFungibleClass(input: {
  incoming: readonly FungibleIncomingRow[];
  existing: readonly FungibleExistingTx[];
  windowDays: number;
}): {
  matches: Array<{ incomingId: string; existingTxId: string }>;
  unmatchedIncomingIds: string[];
} {
  const ledger = input.existing.map((tx) => ({
    id: tx.id,
    date: tx.date,
    bookedBySnapshots: new Set(tx.bookedBySnapshots),
    bookedBySources: new Set(tx.bookedBySources),
  }));
  const snapshots = new Map<string, FungibleIncomingRow[]>();
  for (const row of input.incoming) {
    snapshots.set(row.snapshotKey, [
      ...(snapshots.get(row.snapshotKey) ?? []),
      row,
    ]);
  }
  const tierOf = (rows: readonly FungibleIncomingRow[]) =>
    Math.max(...rows.map((row) => sourceAuthorityTier({ source: row.source })));
  const order = [...snapshots.entries()].sort(
    ([leftKey, leftRows], [rightKey, rightRows]) =>
      tierOf(rightRows) - tierOf(leftRows) ||
      (leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0),
  );

  const matches: Array<{ incomingId: string; existingTxId: string }> = [];
  const unmatchedIncomingIds: string[] = [];
  for (const [snapshotKey, rows] of order) {
    const sortedRows = [...rows].sort(byDateThenId);
    const eligible = ledger
      .filter((tx) => !tx.bookedBySnapshots.has(snapshotKey))
      .sort(byDateThenId);
    const { pairs, unmatched } = twoPointerMatch(
      sortedRows,
      eligible,
      input.windowDays,
    );
    for (const [row, tx] of pairs) {
      matches.push({ incomingId: row.id, existingTxId: tx.id });
      tx.bookedBySnapshots.add(snapshotKey);
      tx.bookedBySources.add(row.source);
    }
    for (const row of unmatched) {
      unmatchedIncomingIds.push(row.id);
      ledger.push({
        id: row.id,
        date: row.date,
        bookedBySnapshots: new Set([snapshotKey]),
        bookedBySources: new Set([row.source]),
      });
    }
  }
  return { matches, unmatchedIncomingIds };
}

/**
 * One row's choice among its class's ledger transactions, for a row that
 * reconciles alone. A transaction already holding the row's snapshot (or,
 * when the snapshot is unknown, its source) holds a different real charge,
 * so with none left the row is a new charge: Monarch booked two `$2.90` taps
 * and Copilot attached two, so a third Copilot tap is a third ride. Otherwise
 * it attaches to the closest-dated, lowest-id transaction in the window:
 * identical candidates need no member to break their symmetry.
 *
 * `sameSnapshotPeerCount` counts the snapshot's other unreconciled rows of
 * this class. While peers remain and candidates sit on different dates, one
 * row's pick could take the transaction a peer needs, so the result is
 * `ambiguous`: fold the whole class with `matchFungibleClass` instead.
 */
export function pickFungibleAttachCandidate(input: {
  incoming: FungibleIncomingRow;
  candidates: readonly FungibleExistingTx[];
  windowDays: number;
  sameSnapshotPeerCount: number;
}):
  | { kind: "attach"; existingTxId: string }
  | { kind: "create_distinct" }
  | { kind: "ambiguous" } {
  const { incoming } = input;
  const eligible = input.candidates
    .filter((tx) =>
      incoming.snapshotKey
        ? !tx.bookedBySnapshots.includes(incoming.snapshotKey)
        : !tx.bookedBySources.includes(incoming.source),
    )
    .map((tx) => ({
      tx,
      distance: Math.abs(plainDateDaysBetween(incoming.date, tx.date)),
    }))
    .filter(({ distance }) => distance <= input.windowDays);
  if (eligible.length === 0) return { kind: "create_distinct" };
  if (
    input.sameSnapshotPeerCount > 0 &&
    new Set(eligible.map(({ tx }) => tx.date)).size > 1
  ) {
    return { kind: "ambiguous" };
  }
  const [best] = eligible.sort(
    (left, right) =>
      left.distance - right.distance || byDateThenId(left.tx, right.tx),
  );
  return { kind: "attach", existingTxId: best!.tx.id };
}

export type CardinalityInvariantResult =
  | { ok: true }
  | {
      ok: false;
      reason: "under_count" | "over_count";
      minExpected: number;
      maxExpected: number;
      ledgerCount: number;
      summary: string;
    };

/**
 * Whether the ledger holds a believable number of a class's charges for one
 * period every listed snapshot covers. Each snapshot lists distinct real
 * charges, so the ledger holds at least `max_S count_S` (any fewer hides a
 * charge some snapshot saw). An issuer-native snapshot is exact, so with one
 * the ledger holds exactly the largest issuer count: an aggregator listing
 * more carries a phantom. Without one the only bound above is
 * `sum_S count_S`, each snapshot seeing different charges. With no snapshot
 * there is nothing to check.
 */
export function checkCardinalityInvariant(input: {
  classKey: string;
  snapshotCounts: ReadonlyArray<{
    snapshotKey: string;
    source: string;
    authorityTier: SourceAuthorityTier;
    count: number;
  }>;
  ledgerCount: number;
}): CardinalityInvariantResult {
  const { snapshotCounts, ledgerCount } = input;
  if (snapshotCounts.length === 0) return { ok: true };
  const issuer = snapshotCounts.filter((s) => s.authorityTier === 3);
  const bounding = issuer.length > 0 ? issuer : snapshotCounts;
  const widest = bounding.reduce((best, s) =>
    s.count > best.count ? s : best,
  );
  const minExpected = widest.count;
  const maxExpected =
    issuer.length > 0
      ? minExpected
      : snapshotCounts.reduce((sum, s) => sum + s.count, 0);
  if (ledgerCount >= minExpected && ledgerCount <= maxExpected) {
    return { ok: true };
  }
  const reason = ledgerCount < minExpected ? "under_count" : "over_count";
  const expected =
    minExpected === maxExpected
      ? `${minExpected}`
      : `${minExpected}–${maxExpected}`;
  const summary =
    reason === "under_count"
      ? `${input.classKey}: the ledger holds ${ledgerCount} charge(s) but ${widest.source} (${widest.snapshotKey}) lists ${widest.count}; expected ${expected}.`
      : `${input.classKey}: the ledger holds ${ledgerCount} charge(s) but the snapshots allow at most ${maxExpected}; expected ${expected}.`;
  return {
    ok: false,
    reason,
    minExpected,
    maxExpected,
    ledgerCount,
    summary,
  };
}

const DUPLICATE_ATTACH_MIN_CONFIDENCE = 0.85;
const RARE_AMOUNT_MAX_COUNT_30D = 2;

/**
 * Whether a judged duplicate may attach to an existing transaction. Attaching
 * adds no spending, so the gate is the chance that two real charges collide,
 * not the dollar amount: a confident cross-source judgment attaches when the
 * amount is rare on the account in 30 days or the merchant matches too.
 */
export function isDuplicateAttachAllowed(input: {
  confidence: number;
  sameAmountCountOnAccountIn30d: number;
  sameMerchantAndAmount: boolean;
  crossSource: boolean;
}): boolean {
  return (
    input.confidence >= DUPLICATE_ATTACH_MIN_CONFIDENCE &&
    input.crossSource &&
    (input.sameAmountCountOnAccountIn30d <= RARE_AMOUNT_MAX_COUNT_30D ||
      input.sameMerchantAndAmount)
  );
}
