import { sourceOccurrenceIdentityKind } from "@cubby/schemas/source-occurrence-fields";

import { withinPostingDateWindow } from "~/server/domains/financial-transaction/policy/settlement-window";
import { canonicalDescriptor } from "~/server/domains/financial-transaction/policy/statement-account";

export const historicalAttachmentRule = "historical-evidence-alias-attachment";
export const legacyProviderAttachmentRule = "legacy-provider-alias-attachment";
export const renamedReexportAttachmentRule =
  "renamed-account-reexport-attachment";
export const exactTwinAttachmentRule = "exact-twin-attachment";

type Descriptor = { rawDescription: string | null; merchant: string | null };

/** Whether a raw description or merchant of each names the same descriptor. */
function sharesDescriptor(left: Descriptor, right: Descriptor): boolean {
  return [left.rawDescription, left.merchant].some((label) => {
    const normalized = canonicalDescriptor(label ?? "");
    return (
      normalized.length > 0 &&
      [right.rawDescription, right.merchant].some(
        (candidate) => canonicalDescriptor(candidate ?? "") === normalized,
      )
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

/** Export preference for the copy that books: Monarch, then Copilot, then Mint. */
const COPY_SOURCE_PREFERENCE = ["monarch", "copilot", "mint"];

const copySourceRank = (source: string) => {
  const rank = COPY_SOURCE_PREFERENCE.indexOf(source);
  return rank < 0 ? COPY_SOURCE_PREFERENCE.length : rank;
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

/**
 * The copy that books for its group, the same from every member: an accepted
 * occurrence, then the preferred export, then a provider identity, then id.
 */
export function canonicalCopy<T extends StatementCopy>(
  group: readonly [T, ...T[]],
): T {
  return group.reduce((best, member) =>
    (Number(member.accepted) - Number(best.accepted) ||
      copySourceRank(best.source) - copySourceRank(member.source) ||
      Number(member.identityKind === "provider") -
        Number(best.identityKind === "provider") ||
      Number(member.occurrenceId < best.occurrenceId)) > 0
      ? member
      : best,
  );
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
export function canonicalRenamedCopy<T extends RenamedCopy>(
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
