import { sourceOccurrenceIdentityKind } from "@cubby/schemas/source-occurrence-fields";

import { normalizeRawVsCleanDescriptor } from "~/server/domains/financial-transaction/policy/bipartite-dedup";
import { withinPostingDateWindow } from "~/server/domains/financial-transaction/policy/settlement-window";
import { canonicalDescriptor } from "~/server/domains/financial-transaction/policy/statement-account";

type Descriptor = { rawDescription: string | null; merchant: string | null };

/**
 * Whether a raw description or merchant of each names the same descriptor:
 * spelled alike, or one card's raw descriptor (`APLPAY BLUE CAFE 0042 CITY
 * ST`) and another export's cleaned name (`Blue Cafe`) for one merchant.
 */
function sharesDescriptor(left: Descriptor, right: Descriptor): boolean {
  const rightLabels = [right.rawDescription, right.merchant];
  const rightMerchants = rightLabels.map((candidate) =>
    normalizeRawVsCleanDescriptor(candidate ?? ""),
  );
  return [left.rawDescription, left.merchant].some((label) => {
    const normalized = canonicalDescriptor(label ?? "");
    const merchant = normalizeRawVsCleanDescriptor(label ?? "");
    return (
      (normalized.length > 0 &&
        rightLabels.some(
          (candidate) => canonicalDescriptor(candidate ?? "") === normalized,
        )) ||
      (merchant.length > 0 && rightMerchants.includes(merchant))
    );
  });
}

export function matchesCopyDateAndDescriptor(
  observation: { statementDate: string } & Descriptor,
  other: {
    postedDate: string | null;
    transactionDate: string | null;
  } & Descriptor,
): boolean {
  if (
    observation.statementDate === other.postedDate ||
    observation.statementDate === other.transactionDate
  )
    return true;
  if (
    ![other.postedDate, other.transactionDate].some(
      (date) =>
        date && withinPostingDateWindow(observation.statementDate, date, 1),
    )
  )
    return false;
  return sharesDescriptor(observation, other);
}

/**
 * The copy date proof that also names the same descriptor on the same day:
 * equal money on one day alone never makes a twin.
 */
export function matchesExactTwin(
  observation: Parameters<typeof matchesCopyDateAndDescriptor>[0],
  other: Parameters<typeof matchesCopyDateAndDescriptor>[1],
): boolean {
  return (
    matchesCopyDateAndDescriptor(observation, other) &&
    sharesDescriptor(observation, other)
  );
}

/** One live, ready, open statement occurrence of a charge on one account. */
export type StatementCopy = {
  occurrenceId: string;
  source: string;
  identityKind: string | null;
  /** A member accepted this occurrence's booking. */
  accepted: boolean;
  statementDate: string;
  providerAmount: bigint;
  rawDescription: string | null;
  merchant: string | null;
  /** The transaction this occurrence already accepts or attaches. */
  transactionId: string | null;
};

/** Two occurrences from different exports that record one charge. */
function isCrossSourceCopy(left: StatementCopy, right: StatementCopy): boolean {
  return (
    left.occurrenceId !== right.occurrenceId &&
    left.source !== right.source &&
    left.providerAmount === right.providerAmount &&
    matchesCopyDateAndDescriptor(left, {
      postedDate: right.statementDate,
      transactionDate: null,
      rawDescription: right.rawDescription,
      merchant: right.merchant,
    })
  );
}

/**
 * `self` with exactly one copy per other source, when the copies are
 * unambiguous: every member copies every other member, and no other row
 * (another charge of a member's source included) copies any member. Two
 * same-source charges therefore never collapse. `rows` are the other ready,
 * open occurrences of the same account and amount. Null without a copy.
 */
export function crossSourceCopyGroup<T extends StatementCopy>(
  self: T,
  rows: readonly T[],
): readonly [T, ...T[]] | null {
  const copies = rows.filter((row) => isCrossSourceCopy(self, row));
  if (!copies.length) return null;
  const group: [T, ...T[]] = [self, ...copies];
  if (new Set(group.map((member) => member.source)).size !== group.length)
    return null;
  const members = new Set(group.map((member) => member.occurrenceId));
  for (const member of group) {
    if (
      group.some(
        (other) => other !== member && !isCrossSourceCopy(member, other),
      ) ||
      rows.some(
        (row) =>
          !members.has(row.occurrenceId) && isCrossSourceCopy(member, row),
      )
    )
      return null;
  }
  return group;
}

/** A statement copy with the account name its export recorded. */
export type RenamedCopy = StatementCopy & {
  accountDescriptor: string | null;
  /** Ready, open, unrejected and on this account: it may book here. */
  bookable: boolean;
};

const isPositionalIdentity = (kind: string | null) =>
  kind === sourceOccurrenceIdentityKind.enum.legacy ||
  kind === sourceOccurrenceIdentityKind.enum.positioned;

/**
 * `self` and the bookable rows that record its charge again under another
 * name of the same account: one source, day, amount and description, each
 * exported under its own account descriptor (a renamed card or a respelled
 * account in one export). Two rows sharing an account descriptor are two
 * charges, so any repeated, missing or provider-keyed copy of the charge
 * makes the group ambiguous. Rows that cannot book here still count toward
 * that proof but never join. Null without a second member.
 */
export function renamedAccountCopyGroup<T extends RenamedCopy>(
  self: T,
  rows: readonly T[],
): readonly [T, ...T[]] | null {
  const descriptor = canonicalDescriptor(self.rawDescription ?? "");
  if (!descriptor || !self.bookable) return null;
  const matching = [
    self,
    ...rows.filter(
      (row) =>
        row.occurrenceId !== self.occurrenceId &&
        row.source === self.source &&
        row.statementDate === self.statementDate &&
        row.providerAmount === self.providerAmount &&
        canonicalDescriptor(row.rawDescription ?? "") === descriptor,
    ),
  ];
  if (
    matching.some(
      (row) =>
        !row.accountDescriptor || !isPositionalIdentity(row.identityKind),
    ) ||
    new Set(matching.map((row) => row.accountDescriptor)).size !==
      matching.length
  )
    return null;
  const [first, second, ...rest] = matching.filter((row) => row.bookable);
  return first && second ? [first, second, ...rest] : null;
}

/**
 * The renamed copy that books for its group, the same from every member: a
 * booked copy, then an accepted one, then a provider identity, then id.
 */
function canonicalRenamedCopy<T extends RenamedCopy>(
  group: readonly [T, ...T[]],
): T {
  return group.reduce((best, member) =>
    (Number(!!member.transactionId) - Number(!!best.transactionId) ||
      Number(member.accepted) - Number(best.accepted) ||
      Number(member.identityKind === "provider") -
        Number(best.identityKind === "provider") ||
      Number(member.occurrenceId < best.occurrenceId)) > 0
      ? member
      : best,
  );
}

/**
 * The rows another renamed copy of their charge stands in for: each
 * unambiguous renamed-account group keeps only its canonical copy, unless
 * its members already hold two transactions.
 */
export function renamedCopyStandIns<T extends RenamedCopy>(
  rows: readonly T[],
): ReadonlySet<string> {
  const away = new Set<string>();
  for (const row of rows) {
    const group = renamedAccountCopyGroup(row, rows);
    if (
      group &&
      new Set(group.flatMap((member) => member.transactionId ?? [])).size <=
        1 &&
      canonicalRenamedCopy(group) !== row
    )
      away.add(row.occurrenceId);
  }
  return away;
}
