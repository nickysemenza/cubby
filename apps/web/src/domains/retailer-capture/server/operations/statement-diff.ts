import type {
  BrowserStatementDiffInput,
  BrowserStatementDiffItem,
  BrowserStatementDiffOut,
  BrowserStatementTransactionRow,
} from "@cubby/schemas/browser-companion";
import {
  parseShortcodeFor,
  type FinancialTransactionShortcode,
} from "@cubby/schemas/identifiers";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";

import { householdLocalDate, plainDateDaysBetween } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  financialAccount,
  financialTransaction,
  ledgerParty,
} from "~/server/generated/entity-table-definitions.gen";

import { ClipRefusal } from "../policy/clip-refusal";
import type { CaptureMember } from "../repo/grants";

const POSTING_TOLERANCE_DAYS = 5;

export type CubbyStatementCandidate = {
  id: string;
  shortcode: FinancialTransactionShortcode;
  amountMinor: bigint;
  transactionDate: string | null;
  postedDate: string | null;
  merchant: string | null;
  rawDescription: string | null;
  status: string;
  kind: string;
};

function addDaysIso(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + deltaDays));
  return dt.toISOString().slice(0, 10);
}

const STOP_WORDS = new Set([
  "the",
  "inc",
  "llc",
  "ltd",
  "com",
  "pos",
  "debit",
  "credit",
  "card",
  "purchase",
  "payment",
  "online",
  "store",
  "www",
]);

function normalizeTokens(text: string | null | undefined): Set<string> {
  if (!text) return new Set();
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, " ")
    .trim()
    .split(/\s+/u)
    .filter(
      (tok) => tok.length >= 2 && !STOP_WORDS.has(tok) && !/^\d+$/u.test(tok),
    );
  return new Set(tokens);
}

function merchantSimilarity(
  rowDescription: string,
  candidate: CubbyStatementCandidate,
): number {
  const a = normalizeTokens(rowDescription);
  if (a.size === 0) return 0;
  const b = normalizeTokens(
    [candidate.merchant, candidate.rawDescription].filter(Boolean).join(" "),
  );
  if (b.size === 0) return 0;
  let overlap = 0;
  for (const tok of a) {
    if (b.has(tok)) overlap++;
    else {
      for (const other of b) {
        if (
          tok.length >= 4 &&
          other.length >= 4 &&
          (tok.startsWith(other) || other.startsWith(tok))
        ) {
          overlap += 0.75;
          break;
        }
      }
    }
  }
  return overlap / Math.min(a.size, b.size);
}

function effectiveSignMode(
  signMode: BrowserStatementDiffInput["signMode"],
  accountKind: string,
): "card" | "depository" {
  if (signMode === "card" || signMode === "depository") return signMode;
  return accountKind === "credit_card" ? "card" : "depository";
}

/**
 * Converts a visible statement row's printed amount into Cubby's
 * `FinancialTransaction.amount` sign convention:
 *   positive (`> 0n`) = charge / outflow (`purchase`, `fee`)
 *   negative (`< 0n`) = credit / refund / inflow (`refund`, `income`)
 */
export function normalizeStatementAmountMinor(
  row: BrowserStatementTransactionRow,
  mode: "card" | "depository",
): bigint {
  const absMinor = BigInt(Math.round(Math.abs(row.amount) * 100));
  if (absMinor === 0n) return 0n;
  if (row.isCredit) return -absMinor;
  if (mode === "card") {
    return row.amount < 0 ? -absMinor : absMinor;
  }
  // Depository (checking/savings): negative printed amounts are debits/outflows.
  return row.amount < 0 ? absMinor : -absMinor;
}

function candidateDayDistance(
  rowDate: string,
  candidate: CubbyStatementCandidate,
): number | null {
  const distances: number[] = [];
  if (candidate.transactionDate) {
    distances.push(
      Math.abs(plainDateDaysBetween(rowDate, candidate.transactionDate)),
    );
  }
  if (candidate.postedDate) {
    distances.push(
      Math.abs(plainDateDaysBetween(rowDate, candidate.postedDate)),
    );
  }
  if (distances.length === 0) return null;
  return Math.min(...distances);
}

/**
 * Pure deterministic one-to-one diff between visible statement rows and Cubby's
 * transactions for one authorized FinancialAccount. Never infers missing bank
 * rows from Cubby transactions absent from this partial page.
 */
export function diffStatementTransactions(options: {
  rows: readonly BrowserStatementTransactionRow[];
  cubbyRows: readonly CubbyStatementCandidate[];
  accountKind: string;
  signMode: BrowserStatementDiffInput["signMode"];
}): Pick<
  BrowserStatementDiffOut,
  | "visibleCount"
  | "matched"
  | "missingFromCubby"
  | "pendingHolds"
  | "refunds"
  | "ambiguous"
> {
  const mode = effectiveSignMode(options.signMode, options.accountKind);
  const matched: BrowserStatementDiffItem[] = [];
  const missingFromCubby: BrowserStatementDiffItem[] = [];
  const pendingHolds: BrowserStatementDiffItem[] = [];
  const refunds: BrowserStatementDiffItem[] = [];
  const ambiguous: BrowserStatementDiffItem[] = [];

  type ScoredCandidate = {
    candidate: CubbyStatementCandidate;
    dayDist: number;
    sim: number;
    pendingBonus: number;
    score: number;
  };

  type PreparedRow = {
    index: number;
    row: BrowserStatementTransactionRow;
    targetMinor: bigint;
    candidates: ScoredCandidate[];
  };

  const prepared: PreparedRow[] = options.rows.map((row, index) => {
    const targetMinor = normalizeStatementAmountMinor(row, mode);
    if (targetMinor === 0n) {
      return { index, row, targetMinor, candidates: [] };
    }
    const candidates: ScoredCandidate[] = [];
    for (const candidate of options.cubbyRows) {
      if (candidate.amountMinor !== targetMinor) continue;
      const dayDist = candidateDayDistance(row.date, candidate);
      if (dayDist === null || dayDist > POSTING_TOLERANCE_DAYS) continue;
      const sim = merchantSimilarity(row.description, candidate);
      const pendingBonus =
        row.pending === (candidate.status === "pending") ? 0.15 : 0;
      // Higher score wins: exact day + strong merchant similarity first.
      const score = sim * 10 - dayDist * 0.6 + pendingBonus;
      candidates.push({ candidate, dayDist, sim, pendingBonus, score });
    }
    candidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.dayDist !== b.dayDist) return a.dayDist - b.dayDist;
      return a.candidate.shortcode.localeCompare(b.candidate.shortcode);
    });
    return { index, row, targetMinor, candidates };
  });

  // Count how many visible rows share an identical (amount, date, status, merchant)
  // bucket so legitimate same-day duplicate charges (e.g. 2x $5.00 coffees)
  // pair one-to-one without false ambiguity, while unrelated visible rows never
  // suppress genuine ambiguity for another merchant or status.
  const visibleBucketKey = (item: {
    targetMinor: bigint;
    row: { date: string; pending: boolean; description: string };
  }) => {
    const normMerchant = [...normalizeTokens(item.row.description)]
      .sort()
      .join(" ");
    return `${item.targetMinor.toString()}:${item.row.date}:${item.row.pending ? "pending" : "posted"}:${normMerchant}`;
  };
  const visibleBucketCounts = new Map<string, number>();
  for (const item of prepared) {
    const bucket = visibleBucketKey(item);
    visibleBucketCounts.set(bucket, (visibleBucketCounts.get(bucket) ?? 0) + 1);
  }

  // Process rows with strongest unambiguous evidence first (posted before pending,
  // fewer candidates first, higher top score first) for deterministic 1-to-1 pairing.
  const order = [...prepared].sort((a, b) => {
    if (a.row.pending !== b.row.pending) return a.row.pending ? 1 : -1;
    const aHas = a.candidates.length > 0 ? 0 : 1;
    const bHas = b.candidates.length > 0 ? 0 : 1;
    if (aHas !== bHas) return aHas - bHas;
    if (a.candidates.length !== b.candidates.length) {
      return a.candidates.length - b.candidates.length;
    }
    const aTop = a.candidates[0]?.score ?? -999;
    const bTop = b.candidates[0]?.score ?? -999;
    if (bTop !== aTop) return bTop - aTop;
    return a.index - b.index;
  });

  const claimed = new Set<string>();
  const resolvedByIndex = new Map<
    number,
    {
      bucket:
        | "matched"
        | "missingFromCubby"
        | "pendingHolds"
        | "refunds"
        | "ambiguous";
      item: BrowserStatementDiffItem;
    }
  >();

  for (const entry of order) {
    const { row, targetMinor } = entry;
    const available = entry.candidates.filter(
      (c) => !claimed.has(c.candidate.id),
    );
    const bucketKey = visibleBucketKey(entry);
    const visibleSameCount = visibleBucketCounts.get(bucketKey) ?? 1;

    const hasMerchantContradiction = (
      cand: (typeof available)[number],
    ): boolean => {
      const rowTokens = normalizeTokens(row.description);
      const candTokens = normalizeTokens(
        [cand.candidate.merchant, cand.candidate.rawDescription]
          .filter(Boolean)
          .join(" "),
      );
      return rowTokens.size > 0 && candTokens.size > 0 && cand.sim === 0;
    };

    if (row.pending) {
      const compatiblePending = available.filter(
        (c) => c.candidate.status === "pending" && !hasMerchantContradiction(c),
      );
      const bestNonContradicting = available.find(
        (c) => !hasMerchantContradiction(c),
      );
      const strongerPostedConflict = Boolean(
        bestNonContradicting &&
        bestNonContradicting.candidate.status !== "pending" &&
        (!compatiblePending[0] ||
          bestNonContradicting.score > compatiblePending[0].score),
      );
      if (compatiblePending.length > 0 && !strongerPostedConflict) {
        const bestPending = compatiblePending[0]!;
        const tiedPendingCount = compatiblePending.filter(
          (c) => Math.abs(bestPending.score - c.score) < 0.25,
        ).length;
        const isPendingTied =
          tiedPendingCount > 1 && tiedPendingCount > visibleSameCount;
        if (isPendingTied) {
          resolvedByIndex.set(entry.index, {
            bucket: "ambiguous",
            item: {
              date: row.date,
              description: row.description,
              amount: row.amount,
              pending: true,
              matchedTransactionShortcode: null,
              matchedDate: null,
              matchedMerchant: null,
              matchedStatus: null,
              candidateShortcodes: compatiblePending
                .slice(0, 5)
                .map((c) => c.candidate.shortcode),
              note: "Multiple pending Cubby transactions match this hold",
            },
          });
          continue;
        }
        claimed.add(bestPending.candidate.id);
        resolvedByIndex.set(entry.index, {
          bucket: "pendingHolds",
          item: {
            date: row.date,
            description: row.description,
            amount: row.amount,
            pending: true,
            matchedTransactionShortcode: bestPending.candidate.shortcode,
            matchedDate:
              bestPending.candidate.transactionDate ??
              bestPending.candidate.postedDate ??
              null,
            matchedMerchant:
              bestPending.candidate.merchant ??
              bestPending.candidate.rawDescription ??
              null,
            matchedStatus: bestPending.candidate.status,
            candidateShortcodes: compatiblePending
              .slice(0, 5)
              .map((c) => c.candidate.shortcode),
            note: "Pending hold (already tracked as pending)",
          },
        });
        continue;
      }
      if (available.length > 0) {
        const hasPostedCandidate = available.some(
          (c) => c.candidate.status !== "pending",
        );
        resolvedByIndex.set(entry.index, {
          bucket: "ambiguous",
          item: {
            date: row.date,
            description: row.description,
            amount: row.amount,
            pending: true,
            matchedTransactionShortcode: null,
            matchedDate: null,
            matchedMerchant: null,
            matchedStatus: null,
            candidateShortcodes: available
              .slice(0, 5)
              .map((c) => c.candidate.shortcode),
            note: hasPostedCandidate
              ? "Pending hold conflicts with an already-posted Cubby transaction of the same amount"
              : "Same amount in Cubby has a different merchant",
          },
        });
        continue;
      }
      resolvedByIndex.set(entry.index, {
        bucket: "pendingHolds",
        item: {
          date: row.date,
          description: row.description,
          amount: row.amount,
          pending: true,
          matchedTransactionShortcode: null,
          matchedDate: null,
          matchedMerchant: null,
          matchedStatus: null,
          candidateShortcodes: [],
          note: "Pending hold — wait for posting",
        },
      });
      continue;
    }

    if (available.length === 0) {
      if (targetMinor < 0n) {
        resolvedByIndex.set(entry.index, {
          bucket: "refunds",
          item: {
            date: row.date,
            description: row.description,
            amount: row.amount,
            pending: false,
            matchedTransactionShortcode: null,
            matchedDate: null,
            matchedMerchant: null,
            matchedStatus: null,
            candidateShortcodes: [],
            note: "Credit / refund not found in Cubby",
          },
        });
      } else {
        resolvedByIndex.set(entry.index, {
          bucket: "missingFromCubby",
          item: {
            date: row.date,
            description: row.description,
            amount: row.amount,
            pending: false,
            matchedTransactionShortcode: null,
            matchedDate: null,
            matchedMerchant: null,
            matchedStatus: null,
            candidateShortcodes: [],
            note: "Posted charge not found in Cubby",
          },
        });
      }
      continue;
    }

    const compatiblePosted = available.filter(
      (c) => c.candidate.status !== "pending" && !hasMerchantContradiction(c),
    );
    const bestNonContradicting = available.find(
      (c) => !hasMerchantContradiction(c),
    );
    const strongerPendingConflict = Boolean(
      bestNonContradicting &&
      bestNonContradicting.candidate.status === "pending" &&
      (!compatiblePosted[0] ||
        bestNonContradicting.score > compatiblePosted[0].score),
    );
    const best = strongerPendingConflict
      ? bestNonContradicting!
      : (compatiblePosted[0] ?? available[0]!);
    const tiedPostedCount =
      !strongerPendingConflict && compatiblePosted.length > 0
        ? compatiblePosted.filter((c) => Math.abs(best.score - c.score) < 0.25)
            .length
        : 0;
    const isTied = tiedPostedCount > 1 && tiedPostedCount > visibleSameCount;

    const merchantContradicts = hasMerchantContradiction(best);
    const statusContradicts =
      strongerPendingConflict || best.candidate.status === "pending";

    if (isTied || merchantContradicts || statusContradicts) {
      const displayCandidates = isTied ? compatiblePosted : available;
      resolvedByIndex.set(entry.index, {
        bucket: "ambiguous",
        item: {
          date: row.date,
          description: row.description,
          amount: row.amount,
          pending: false,
          matchedTransactionShortcode: null,
          matchedDate: null,
          matchedMerchant: null,
          matchedStatus: null,
          candidateShortcodes: displayCandidates
            .slice(0, 5)
            .map((c) => c.candidate.shortcode),
          note: isTied
            ? `Matches ${tiedPostedCount} similar transactions in Cubby`
            : statusContradicts
              ? "Cubby still shows this charge as pending"
              : "Same amount & date, different merchant description",
        },
      });
      continue;
    }

    claimed.add(best.candidate.id);
    resolvedByIndex.set(entry.index, {
      bucket: "matched",
      item: {
        date: row.date,
        description: row.description,
        amount: row.amount,
        pending: false,
        matchedTransactionShortcode: best.candidate.shortcode,
        matchedDate:
          best.candidate.transactionDate ?? best.candidate.postedDate ?? null,
        matchedMerchant:
          best.candidate.merchant ?? best.candidate.rawDescription ?? null,
        matchedStatus: best.candidate.status,
        candidateShortcodes: [best.candidate.shortcode],
        note: best.dayDist === 0 ? null : `Posted ${best.dayDist}d apart`,
      },
    });
  }

  // Emit items in original visible order for predictable UI rendering.
  for (let i = 0; i < options.rows.length; i++) {
    const resolved = resolvedByIndex.get(i);
    if (!resolved) continue;
    if (resolved.bucket === "matched") matched.push(resolved.item);
    else if (resolved.bucket === "missingFromCubby")
      missingFromCubby.push(resolved.item);
    else if (resolved.bucket === "pendingHolds")
      pendingHolds.push(resolved.item);
    else if (resolved.bucket === "refunds") refunds.push(resolved.item);
    else ambiguous.push(resolved.item);
  }

  return {
    visibleCount: options.rows.length,
    matched,
    missingFromCubby,
    pendingHolds,
    refunds,
    ambiguous,
  };
}

function isDateInPartyPeriod(
  isoDate: string,
  period: { validFrom?: string | null; validTo?: string | null },
): boolean {
  if (period.validFrom && isoDate < period.validFrom) return false;
  if (period.validTo && isoDate > period.validTo) return false;
  return true;
}

/**
 * Read-only bank/card statement diff scoped to FinancialAccounts the
 * authenticated member is authorized to view. Zero writes, zero persistence.
 */
export async function compareStatementTransactionsForMember(
  db: Database,
  member: CaptureMember,
  input: BrowserStatementDiffInput,
): Promise<BrowserStatementDiffOut> {
  const q = repositoryQueries(db);
  const today = householdLocalDate();

  const [memberParty] = await q
    .select({ shortcode: ledgerParty.shortcode })
    .from(ledgerParty)
    .where(
      and(
        eq(ledgerParty.id, member.ledgerPartyId),
        isNull(ledgerParty.deletedAt),
      ),
    )
    .limit(1);

  const householdParties = await q
    .select({ id: ledgerParty.id })
    .from(ledgerParty)
    .where(
      and(eq(ledgerParty.kind, "household"), isNull(ledgerParty.deletedAt)),
    );
  const householdIds = new Set<string>(householdParties.map((p) => p.id));

  const accountRows = await q
    .select({
      id: financialAccount.id,
      shortcode: financialAccount.shortcode,
      name: financialAccount.name,
      identity: financialAccount.identity,
      ledgerPartyId: financialAccount.ledgerPartyId,
      primaryCardholderId: financialAccount.primaryCardholderId,
      authorizedUsers: financialAccount.authorizedUsers,
    })
    .from(financialAccount)
    .where(isNull(financialAccount.deletedAt))
    .orderBy(desc(financialAccount.updatedAt));

  type AuthorizedAccountAccess = {
    row: (typeof accountRows)[number];
    fullAccess: boolean;
    periods: Array<{ validFrom?: string | null; validTo?: string | null }>;
  };

  const accessibleAccounts: AuthorizedAccountAccess[] = [];
  for (const acct of accountRows) {
    const fullAccess =
      acct.ledgerPartyId === member.ledgerPartyId ||
      acct.primaryCardholderId === member.ledgerPartyId ||
      Boolean(acct.ledgerPartyId && householdIds.has(acct.ledgerPartyId));
    const periods =
      memberParty?.shortcode && Array.isArray(acct.authorizedUsers)
        ? acct.authorizedUsers.filter(
            (entry) => entry?.ledgerPartyId === memberParty.shortcode,
          )
        : [];
    const activeNow = periods.some((p) => isDateInPartyPeriod(today, p));
    if (fullAccess || activeNow) {
      accessibleAccounts.push({ row: acct, fullAccess, periods });
    }
  }

  const accountOptions = accessibleAccounts.map(({ row: acct }) => ({
    shortcode: parseShortcodeFor("financialAccount", acct.shortcode),
    name: acct.name,
    kind: acct.identity?.kind ?? "other",
  }));

  if (!input.accountShortcode) {
    return {
      accounts: accountOptions,
      selectedAccount: null,
      visibleCount: input.transactions.length,
      matched: [],
      missingFromCubby: [],
      pendingHolds: [],
      refunds: [],
      ambiguous: [],
    };
  }

  const targetAccess = accessibleAccounts.find(
    ({ row: acct }) => acct.shortcode === input.accountShortcode,
  );
  if (!targetAccess) {
    throw new ClipRefusal(
      "not_found",
      `Financial account ${input.accountShortcode} was not found.`,
    );
  }
  const target = targetAccess.row;

  const selectedOption = {
    shortcode: parseShortcodeFor("financialAccount", target.shortcode),
    name: target.name,
    kind: target.identity?.kind ?? "other",
  };

  if (input.transactions.length === 0) {
    return {
      accounts: accountOptions,
      selectedAccount: selectedOption,
      visibleCount: 0,
      matched: [],
      missingFromCubby: [],
      pendingHolds: [],
      refunds: [],
      ambiguous: [],
    };
  }

  const resolvedMode = effectiveSignMode(input.signMode, selectedOption.kind);
  const targetAmounts = [
    ...new Set(
      input.transactions
        .map((row) => normalizeStatementAmountMinor(row, resolvedMode))
        .filter((amt) => amt !== 0n),
    ),
  ];

  let minDate = input.transactions[0]!.date;
  let maxDate = input.transactions[0]!.date;
  for (const row of input.transactions) {
    if (row.date < minDate) minDate = row.date;
    if (row.date > maxDate) maxDate = row.date;
  }
  const windowStart = addDaysIso(minDate, -POSTING_TOLERANCE_DAYS);
  const windowEnd = addDaysIso(maxDate, POSTING_TOLERANCE_DAYS);

  const txRows =
    targetAmounts.length === 0
      ? []
      : await q
          .select({
            id: financialTransaction.id,
            shortcode: financialTransaction.shortcode,
            amount: financialTransaction.amount,
            transactionDate: financialTransaction.transactionDate,
            postedDate: financialTransaction.postedDate,
            merchant: financialTransaction.merchant,
            rawDescription: financialTransaction.rawDescription,
            status: financialTransaction.status,
            kind: financialTransaction.kind,
          })
          .from(financialTransaction)
          .where(
            and(
              eq(financialTransaction.accountId, target.id),
              isNull(financialTransaction.deletedAt),
              ne(financialTransaction.status, "void"),
              inArray(financialTransaction.amount, targetAmounts),
              or(
                and(
                  gte(financialTransaction.transactionDate, windowStart),
                  lte(financialTransaction.transactionDate, windowEnd),
                ),
                and(
                  gte(financialTransaction.postedDate, windowStart),
                  lte(financialTransaction.postedDate, windowEnd),
                ),
                sql`coalesce(${financialTransaction.transactionDate}, ${financialTransaction.postedDate}) BETWEEN ${windowStart} AND ${windowEnd}`,
              ),
            ),
          )
          .orderBy(
            asc(
              sql`coalesce(${financialTransaction.transactionDate}, ${financialTransaction.postedDate})`,
            ),
            asc(financialTransaction.id),
          );

  const authorizedTxRows = targetAccess.fullAccess
    ? txRows
    : txRows.filter((row) => {
        const effectiveDate = row.transactionDate ?? row.postedDate;
        return Boolean(
          effectiveDate &&
          targetAccess.periods.some((p) =>
            isDateInPartyPeriod(effectiveDate, p),
          ),
        );
      });

  const cubbyCandidates: CubbyStatementCandidate[] = authorizedTxRows.map(
    (row) => ({
      id: row.id,
      shortcode: parseShortcodeFor("financialTransaction", row.shortcode),
      amountMinor: BigInt(row.amount),
      transactionDate: row.transactionDate,
      postedDate: row.postedDate,
      merchant: row.merchant,
      rawDescription: row.rawDescription,
      status: row.status,
      kind: row.kind,
    }),
  );

  const diff = diffStatementTransactions({
    rows: input.transactions,
    cubbyRows: cubbyCandidates,
    accountKind: selectedOption.kind,
    signMode: input.signMode,
  });

  return {
    accounts: accountOptions,
    selectedAccount: selectedOption,
    ...diff,
  };
}
