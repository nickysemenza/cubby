import type {
  FinancialAccountCardNumber,
  FinancialAccountIdentity,
  FinancialAccountSourceAlias,
} from "@cubby/schemas/financial-account";

/**
 * Deliberately *not* the identity module's canonicalizer: this one only
 * compares account descriptors, so it must stay free to change. Sharing it
 * would let a descriptor-matching tweak silently re-hash every stored source
 * ref. NFKC folds a no-break space into an ordinary one.
 */
export const canonicalDescriptor = (value: string) =>
  value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

/**
 * Punctuation-tolerant descriptor key for comparing account aliases when
 * exports vary formatting such as `(...4779)` vs `(4779)` vs `...4779`,
 * hyphens, or trademark marks. Marks go before NFKC, which spells `™` as
 * the letters `tm`.
 */
const looseDescriptor = (value: string) =>
  canonicalDescriptor(value.replace(/[®™©℠]/gu, ""))
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

export const externalAlias = (source: string, id: string) =>
  JSON.stringify(["external", source, id]);
export const descriptionAlias = (source: string, label: string) =>
  JSON.stringify(["descriptor", source, canonicalDescriptor(label)]);

/** Defensively deduplicate stored sourceAliases before reading or comparing. */
export const deduplicateSourceAliases = (
  aliases: readonly FinancialAccountSourceAlias[],
): FinancialAccountSourceAlias[] => {
  const seen = new Set<string>();
  const unique: FinancialAccountSourceAlias[] = [];
  for (const alias of aliases) {
    const key = JSON.stringify([
      alias.source,
      canonicalDescriptor(alias.alias),
      alias.externalAccountId,
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(alias);
  }
  return unique;
};

/** The descriptor's last standalone four digits, never the tail of a longer number. */
const descriptorLast4 = (descriptor: string) =>
  descriptor.match(/(?<!\d)(\d{4})(?!.*\d)/)?.[1] ?? null;

const networkFromDescriptor = (descriptor: string) => {
  const normalized = canonicalDescriptor(descriptor);
  if (normalized.includes("visa")) return "visa" as const;
  if (normalized.includes("mastercard")) return "mastercard" as const;
  if (normalized.includes("amex") || normalized.includes("american express"))
    return "amex" as const;
  if (normalized.includes("discover")) return "discover" as const;
  return null;
};

type DescriptorBankType = "checking" | "savings" | "money_market";

const bankAccountTypeFromDescriptor = (
  descriptor: string,
): DescriptorBankType | null => {
  const normalized = looseDescriptor(descriptor);
  if (/\bchecking\b/u.test(normalized)) return "checking";
  if (/\bmoney market\b/u.test(normalized)) return "money_market";
  if (
    /\b(?:savings|time account|certificate of deposit|cd)\b/u.test(normalized)
  )
    return "savings";
  return null;
};

const isCreditCardDescriptor = (descriptor: string) => {
  const normalized = looseDescriptor(descriptor);
  return (
    networkFromDescriptor(descriptor) !== null ||
    /\bcredit\s*card\b/u.test(normalized)
  );
};

const descriptorBase = (value: string) =>
  looseDescriptor(value)
    .replace(/\b\d{4}\b/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();

const descriptorMatches = (left: string, right: string) => {
  if (canonicalDescriptor(left) === canonicalDescriptor(right)) return true;
  const looseLeft = looseDescriptor(left);
  return looseLeft.length > 0 && looseLeft === looseDescriptor(right);
};

export type StatementAccountCandidate = {
  id: string;
  name?: string;
  identity: FinancialAccountIdentity;
  cardNumbers: readonly FinancialAccountCardNumber[];
  sourceAliases: readonly FinancialAccountSourceAlias[];
  providerVendorId?: string | null;
  /** The issuing institution's names (its provider Vendor and aliases). */
  institutions?: readonly string[];
};

/** A card number in force on `date`; an unknown date proves no window. */
const cardInForce = (card: FinancialAccountCardNumber, date: string | null) =>
  date !== null &&
  (card.validFrom === null || card.validFrom <= date) &&
  (card.validTo === null || date <= card.validTo);

export type StatementAccountMatch<A> =
  | {
      kind: "matched";
      account: A;
      rule: "account_alias" | "card_last_four";
      aliasKey?: string;
    }
  /** Two or more accounts fit the strongest rule that matched: a member decides. */
  | { kind: "ambiguous"; candidates: A[] }
  | { kind: "none"; conflict?: true };

/**
 * The live account a statement row names, from the first rule that finds any
 * candidate; each rule decides only a unique candidate.
 * 1. A source alias carrying the row's provider account id. An alias with
 *    another provider id claiming the row's descriptor stops automatic
 *    resolution.
 * 2. A source alias bound to the descriptor (exact canonical or
 *    punctuation-tolerant), including when `row.providerAccountId` is present
 *    and no account claims a conflicting externalAccountId for that descriptor.
 * 3. The descriptor's last four on an active card or account-number/alias
 *    suffix, with compatible account-kind and institution/name evidence (for
 *    both credit cards and bank accounts such as checking/savings). The
 *    holder's name or any source's alias sharing the descriptor's base is
 *    evidence on its own; another source's alias spelling the whole
 *    descriptor holds the ending outside its card's validity window. For a
 *    sender-proven payment notice, the issuer already identifies the
 *    institution: the ending must be unique among its compatible active cards.
 *    Otherwise its holders are candidates a member chooses among.
 */
export function matchStatementAccount<A extends StatementAccountCandidate>(
  row: {
    source: string;
    /** An issuer proven independently by the original notice sender. */
    issuerVendorId?: string;
    descriptor: string;
    providerAccountId: string | null;
    /** The row's statement date: a card number counts only while in force. */
    date: string | null;
  },
  accounts: readonly A[],
  _options: { recoverDescriptor?: true } = {},
): StatementAccountMatch<A> {
  const decide = (
    candidates: A[],
    aliasKey: string,
  ): StatementAccountMatch<A> | null =>
    candidates.length === 1
      ? {
          kind: "matched",
          account: candidates[0]!,
          rule: "account_alias",
          aliasKey,
        }
      : candidates.length
        ? { kind: "ambiguous", candidates }
        : null;
  const descriptor = canonicalDescriptor(row.descriptor);
  const loose = looseDescriptor(row.descriptor);
  const base = descriptorBase(row.descriptor);
  const network = networkFromDescriptor(descriptor);
  const bankType = bankAccountTypeFromDescriptor(row.descriptor);
  const creditCardDescriptor = isCreditCardDescriptor(row.descriptor);
  // Only an explicitly labeled five-digit ending on this card network maps to
  // its final four. Statement rows still require a standalone four-digit token.
  const five = row.issuerVendorId
    ? descriptor.match(/\bending(?:\s+in)?[\s:|*#-]*(\d{5})$/u)?.[1]
    : undefined;
  const last4 = five?.slice(-4) ?? descriptorLast4(row.descriptor);
  const aliasesByAccount = new Map(
    accounts.map((account) => [
      account,
      deduplicateSourceAliases(account.sourceAliases),
    ]),
  );
  const aliasesOf = (account: A) =>
    aliasesByAccount.get(account) ??
    deduplicateSourceAliases(account.sourceAliases);
  const compatibleNetwork = (account: A) =>
    !network ||
    account.identity.kind !== "credit_card" ||
    !account.identity.network ||
    network === account.identity.network;
  const compatibleKind = (account: A) => {
    if (bankType !== null)
      return (
        account.identity.kind === "bank_account" &&
        (account.identity.accountType === bankType ||
          account.identity.accountType === "other")
      );
    if (creditCardDescriptor)
      return (
        account.identity.kind === "credit_card" && compatibleNetwork(account)
      );
    return compatibleNetwork(account);
  };
  const candidates = row.issuerVendorId
    ? accounts.filter(
        (account) =>
          account.providerVendorId === row.issuerVendorId &&
          account.identity.kind === "credit_card" &&
          compatibleNetwork(account) &&
          (!five || account.identity.network === "amex"),
      )
    : accounts;
  const sourceAliasesForRow = (account: A) =>
    aliasesOf(account).filter((alias) => alias.source === row.source);
  const sourceAlias = (
    account: A,
    test: (alias: FinancialAccountSourceAlias) => boolean,
  ) => sourceAliasesForRow(account).some(test);
  const descriptorAlias = (): StatementAccountMatch<A> | null => {
    const exact = candidates.flatMap((account) => {
      const matched = sourceAliasesForRow(account).find(
        (alias) => canonicalDescriptor(alias.alias) === descriptor,
      );
      return matched ? [{ account, matched }] : [];
    });
    if (exact.length)
      return decide(
        exact.map(({ account }) => account),
        descriptionAlias(row.source, exact[0]!.matched.alias),
      );
    if (!loose.length) return null;
    const tolerant = candidates.flatMap((account) => {
      const matched = sourceAliasesForRow(account).find(
        (alias) => looseDescriptor(alias.alias) === loose,
      );
      return matched ? [{ account, matched }] : [];
    });
    if (!tolerant.length) return null;
    return decide(
      tolerant.map(({ account }) => account),
      descriptionAlias(row.source, tolerant[0]!.matched.alias),
    );
  };
  if (row.providerAccountId) {
    const scoped = decide(
      candidates.filter((account) =>
        sourceAlias(
          account,
          (alias) => alias.externalAccountId === row.providerAccountId,
        ),
      ),
      externalAlias(row.source, row.providerAccountId),
    );
    if (scoped) return scoped;
    if (
      accounts.some((account) =>
        sourceAlias(
          account,
          (alias) =>
            alias.externalAccountId !== null &&
            alias.externalAccountId !== row.providerAccountId &&
            descriptorMatches(alias.alias, row.descriptor),
        ),
      )
    )
      return { kind: "none", conflict: true };
  }
  if (!row.issuerVendorId || !last4) {
    const aliased = descriptorAlias();
    if (aliased) return aliased;
  }
  // Another source's alias spelling this exact descriptor, ending included:
  // aggregators label an account's whole history with its current ending, so
  // that label holds the ending regardless of a card's validity window.
  const labelsDescriptor = (account: A) =>
    loose.length > 0 &&
    aliasesOf(account).some((alias) => looseDescriptor(alias.alias) === loose);
  const holdsLast4 = (account: A, digits: string) => {
    if (row.issuerVendorId)
      return account.cardNumbers.some(
        (card) => card.last4 === digits && cardInForce(card, row.date),
      );
    if (labelsDescriptor(account)) return true;
    if (account.cardNumbers.some((card) => card.last4 === digits))
      return account.cardNumbers.some(
        (card) => card.last4 === digits && cardInForce(card, row.date),
      );
    return (
      aliasesOf(account).some(
        (alias) => descriptorLast4(alias.alias) === digits,
      ) ||
      (account.name !== undefined && descriptorLast4(account.name) === digits)
    );
  };
  const holders = last4
    ? candidates.filter(
        (account) => holdsLast4(account, last4) && compatibleKind(account),
      )
    : [];
  const institutionMatches = (account: A) =>
    (account.institutions ?? []).some((name) => {
      const institution = canonicalDescriptor(name);
      if (institution.length > 0 && descriptor.includes(institution))
        return true;
      const looseInstitution = looseDescriptor(name);
      return looseInstitution.length > 0 && loose.includes(looseInstitution);
    });
  const nameOrAliasMatchesBase = (account: A) => {
    if (!base.length) return false;
    if (account.name && descriptorBase(account.name) === base) return true;
    return aliasesOf(account).some(
      (alias) => descriptorBase(alias.alias) === base,
    );
  };
  // `holders` already passed `compatibleKind`, so a bank type or network the
  // descriptor names agrees with the holder's.
  const evidenced = (account: A) => {
    if (row.issuerVendorId !== undefined)
      return account.identity.kind === "credit_card";
    // The holder's name or any source's alias carries this descriptor's base:
    // name and ending corroborate each other without a network word, e.g. an
    // aggregator's `Platinum Card® (...1234)`.
    if (nameOrAliasMatchesBase(account)) return true;
    if (account.identity.kind === "credit_card")
      return (
        institutionMatches(account) &&
        ((network !== null && account.identity.network === network) ||
          creditCardDescriptor)
      );
    if (account.identity.kind === "bank_account")
      return institutionMatches(account);
    return false;
  };
  const [holder] = holders;
  if (holder && holders.length === 1 && evidenced(holder))
    return { kind: "matched", account: holder, rule: "card_last_four" };
  if (holders.length) return { kind: "ambiguous", candidates: holders };
  return { kind: "none" };
}
