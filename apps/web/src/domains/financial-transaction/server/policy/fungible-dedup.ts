import { plainDateDaysBetween } from "~/lib/household-date";

import { normalizeRawVsCleanDescriptor } from "./bipartite-dedup";
import { parseP2pDescriptor } from "./p2p-stored-value";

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
  const p2p = parseP2pDescriptor(merchant, rawDescription);
  if (p2p) {
    const counterparty = normalizeRawVsCleanDescriptor(p2p.counterparty);
    const memo = normalizeRawVsCleanDescriptor(p2p.memo);
    if (counterparty && memo) return `p2p:${counterparty}:${memo}`;
  }
  const normalized =
    (merchant ? normalizeRawVsCleanDescriptor(merchant) : "") ||
    (rawDescription ? normalizeRawVsCleanDescriptor(rawDescription) : "");
  return (
    MERCHANT_ALIASES.find(([pattern]) => pattern.test(normalized))?.[1] ??
    normalized
  );
}

/** One statement row of a fungible class, from one snapshot (import). */
export type FungibleIncomingRow = {
  date: string;
  /** The import that listed the row (`physicalImportId`, else batch or source). */
  snapshotKey: string;
};

/** One ledger transaction of a fungible class and the rows it already books. */
export type FungibleExistingTx = {
  id: string;
  date: string;
  bookedBySnapshots: readonly string[];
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
 * One row's choice among its class's ledger transactions, for a row that
 * reconciles alone. A transaction already holding the row's snapshot holds
 * a different real charge,
 * so with none left the row is a new charge: Monarch booked two `$2.90` taps
 * and Copilot attached two, so a third Copilot tap is a third ride. Otherwise
 * it attaches to the closest-dated, lowest-id transaction in the window:
 * identical candidates need no member to break their symmetry.
 *
 * `sameSnapshotPeerCount` counts the snapshot's other unreconciled rows of
 * this class. While peers remain and candidates sit on different dates, one
 * row's pick could take the transaction a peer needs, so the result is
 * `ambiguous` and the caller continues through duplicate review.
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
    .filter((tx) => !tx.bookedBySnapshots.includes(incoming.snapshotKey))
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
