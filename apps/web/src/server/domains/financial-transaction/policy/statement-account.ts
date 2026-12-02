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

export const externalAlias = (source: string, id: string) =>
  JSON.stringify(["external", source, id]);
export const descriptionAlias = (source: string, label: string) =>
  JSON.stringify(["descriptor", source, canonicalDescriptor(label)]);

/** The descriptor's last standalone four digits, never the tail of a longer number. */
export const descriptorLast4 = (descriptor: string) =>
  descriptor.match(/(?<!\d)(\d{4})(?!.*\d)/)?.[1] ?? null;

export const networkFromDescriptor = (descriptor: string) => {
  const normalized = canonicalDescriptor(descriptor);
  if (normalized.includes("visa")) return "visa" as const;
  if (normalized.includes("mastercard")) return "mastercard" as const;
  if (normalized.includes("amex") || normalized.includes("american express"))
    return "amex" as const;
  if (normalized.includes("discover")) return "discover" as const;
  return null;
};

export type StatementAccountCandidate = {
  id: string;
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
 * 2. A source alias bound to the descriptor alone. An unregistered provider
 *    id requires an explicit answer to establish its own alias.
 * 3. The descriptor's last four on a card the account carried on the row's
 *    date, excluding cards of another named network. It decides only with
 *    account-type and institution evidence too: a credit card of the
 *    network the descriptor names, from an institution the descriptor
 *    names. For a sender-proven payment notice, the issuer already identifies
 *    the institution: the ending must be unique among its compatible cards.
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
  options: { recoverDescriptor?: true } = {},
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
  const network = networkFromDescriptor(descriptor);
  // Only an explicitly labeled five-digit ending on this card network maps to
  // its final four. Statement rows still require a standalone four-digit token.
  const five = row.issuerVendorId
    ? descriptor.match(/\bending(?:\s+in)?[\s:|*#-]*(\d{5})$/u)?.[1]
    : undefined;
  const last4 = five?.slice(-4) ?? descriptorLast4(row.descriptor);
  const compatibleNetwork = (account: A) =>
    !network ||
    account.identity.kind !== "credit_card" ||
    !account.identity.network ||
    network === account.identity.network;
  const candidates = row.issuerVendorId
    ? accounts.filter(
        (account) =>
          account.providerVendorId === row.issuerVendorId &&
          account.identity.kind === "credit_card" &&
          compatibleNetwork(account) &&
          (!five || account.identity.network === "amex"),
      )
    : accounts;
  const descriptorAlias = () =>
    decide(
      candidates.filter((account) =>
        sourceAlias(
          account,
          (alias) =>
            alias.externalAccountId === null &&
            canonicalDescriptor(alias.alias) === descriptor,
        ),
      ),
      descriptionAlias(row.source, descriptor),
    );
  const sourceAlias = (
    account: A,
    test: (alias: FinancialAccountSourceAlias) => boolean,
  ) =>
    account.sourceAliases.some(
      (alias) => alias.source === row.source && test(alias),
    );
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
            canonicalDescriptor(alias.alias) === descriptor,
        ),
      )
    )
      return { kind: "none", conflict: true };
  } else if (!row.issuerVendorId || !last4) {
    const aliased = descriptorAlias();
    if (aliased) return aliased;
  }
  const holders = last4
    ? candidates.filter(
        (account) =>
          account.cardNumbers.some(
            (card) => card.last4 === last4 && cardInForce(card, row.date),
          ) && compatibleNetwork(account),
      )
    : [];
  const evidenced = (account: A) =>
    account.identity.kind === "credit_card" &&
    (row.issuerVendorId !== undefined ||
      (network !== null &&
        account.identity.network === network &&
        (account.institutions ?? []).some((name) => {
          const institution = canonicalDescriptor(name);
          return institution.length > 0 && descriptor.includes(institution);
        })));
  const [holder] = holders;
  if (
    holder &&
    holders.length === 1 &&
    evidenced(holder) &&
    !row.providerAccountId
  )
    return { kind: "matched", account: holder, rule: "card_last_four" };
  if (holders.length > 1 || (holders.length && !options.recoverDescriptor))
    return { kind: "ambiguous", candidates: holders };
  const recovery = row.providerAccountId ? descriptorAlias() : null;
  if (recovery?.kind === "matched" && !options.recoverDescriptor)
    return { kind: "ambiguous", candidates: [recovery.account] };
  return (
    recovery ??
    (holders.length
      ? { kind: "ambiguous", candidates: holders }
      : { kind: "none" })
  );
}
