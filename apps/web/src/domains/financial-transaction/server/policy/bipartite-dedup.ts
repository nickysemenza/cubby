import { parseBankDescriptor } from "@cubby/schemas/financial-transaction-fields";

/** A `$0.00` statement row records no money and never books. */
export function isZeroAmountStatementRow(amountMinor: bigint): boolean {
  return amountMinor === 0n;
}

/** Wallet markers a card prints before the merchant (`APLPAY BLUE CAFE`). */
export const WALLET_PREFIX =
  /^[ \t]*(APLPAY|APPLE PAY|GOOGLE PAY|GPAY)[ \t]+/iu;

/**
 * One merchant key for a raw card descriptor and an aggregator's cleaned
 * name: wallet marker, processor prefix, store and phone numbers and a
 * trailing `CITY ST` go (`parseBankDescriptor`), then punctuation folds to
 * spaces. Empty when fewer than three letters remain, so a bare number or
 * code never matches another.
 */
export function normalizeRawVsCleanDescriptor(raw: string): string {
  const merchant = parseBankDescriptor(
    raw.normalize("NFKC").replace(WALLET_PREFIX, ""),
  ).merchant;
  return merchant
    ? merchant
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim()
        .replace(/\s+/gu, " ")
    : "";
}

/** One open statement row of a charge on the caller's account. */
export type BipartiteCopy = {
  occurrenceId: string;
  source: string;
  statementDate: string;
  providerAmount: bigint;
  /** The transaction this row already books, if any. */
  transactionId: string | null;
};

type BipartiteCopyMatch =
  | { kind: "none" }
  | { kind: "ambiguous" }
  | {
      kind: "matched";
      /** The transaction `self` records. */
      transactionId: string;
      /** Every unbooked row of `self`'s source, paired 1:1. */
      pairs: readonly { occurrenceId: string; transactionId: string }[];
    };

const byId = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

/**
 * n-to-n pairing of identical charges that several exports list on one
 * account, day and amount (two transit taps in each of two exports). `rows`
 * are the other open rows already scoped to `self`'s account; only those of
 * `self`'s day and amount count. Every source must list the same number
 * `n >= 2` of charges, and one other source must book each of its `n` rows
 * to its own transaction. Those transactions, less the ones `self`'s source
 * already books, pair with `self`'s source's unbooked rows in id order, so
 * every member of the group derives the same pairing. Differing counts, a
 * shared or missing booking, or a reference source that leaves rows unbooked
 * are ambiguous; a lone charge per source is left to the 1:1 copy proof.
 */
export function computeBipartiteCopyMatches<T extends BipartiteCopy>(
  self: T,
  rows: readonly T[],
): BipartiteCopyMatch {
  const group = [
    self,
    ...rows.filter(
      (row) =>
        row.occurrenceId !== self.occurrenceId &&
        row.statementDate === self.statementDate &&
        row.providerAmount === self.providerAmount,
    ),
  ];
  const bySource = new Map<string, T[]>();
  for (const row of group) {
    bySource.set(row.source, [...(bySource.get(row.source) ?? []), row]);
  }
  const own = bySource.get(self.source) ?? [self];
  if (own.length < 2 || bySource.size < 2) return { kind: "none" };
  const others = [...bySource.entries()].filter(
    ([source]) => source !== self.source,
  );
  if (others.some(([, list]) => list.length !== own.length)) {
    return { kind: "ambiguous" };
  }
  const bookedSets = others.flatMap(([, list]) => {
    const ids = list.flatMap((row) =>
      row.transactionId ? [row.transactionId] : [],
    );
    return ids.length === list.length && new Set(ids).size === list.length
      ? [ids]
      : [];
  });
  const [reference, ...otherReferences] = bookedSets;
  if (!reference) return { kind: "ambiguous" };
  const targets = new Set(reference);
  if (otherReferences.some((ids) => ids.some((id) => !targets.has(id)))) {
    return { kind: "ambiguous" };
  }
  const ownBooked = own.flatMap((row) =>
    row.transactionId ? [row.transactionId] : [],
  );
  if (
    ownBooked.some((id) => !targets.has(id)) ||
    new Set(ownBooked).size !== ownBooked.length
  ) {
    return { kind: "ambiguous" };
  }
  const free = [...targets].filter((id) => !ownBooked.includes(id)).sort(byId);
  const unbooked = own
    .filter((row) => row.transactionId === null)
    .sort((left, right) => byId(left.occurrenceId, right.occurrenceId));
  if (free.length !== unbooked.length) return { kind: "ambiguous" };
  const pairs = unbooked.map((row, index) => ({
    occurrenceId: row.occurrenceId,
    transactionId: free[index]!,
  }));
  const mine = pairs.find((pair) => pair.occurrenceId === self.occurrenceId);
  return mine
    ? { kind: "matched", transactionId: mine.transactionId, pairs }
    : { kind: "none" };
}
