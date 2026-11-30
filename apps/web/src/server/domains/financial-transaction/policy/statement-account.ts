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
};

export type StatementAccountMatch<A> =
  | { kind: "matched"; account: A }
  /** Two or more accounts fit the strongest rule that matched: a member decides. */
  | { kind: "ambiguous"; candidates: A[] }
  /** `learnable`: accepted transactions on the same descriptor may still decide it. */
  | { kind: "none"; learnable: boolean };

/**
 * The live account a statement row names, from the first rule that finds any
 * candidate; each rule decides only a unique candidate.
 * 1. A source alias carrying the row's provider account id.
 * 2. A source alias equal to the canonical descriptor. A provider account id
 *    no alias carries falls back here, unless an alias with another provider
 *    id claims that descriptor: then it names a different account.
 * 3. The descriptor's last four on any card the account has carried, or ending
 *    any of its aliases, excluding cards of another named network.
 * 4. `learned`: the accounts of the descriptor's accepted transactions.
 */
export function matchStatementAccount<A extends StatementAccountCandidate>(
  row: { source: string; descriptor: string; providerAccountId: string | null },
  accounts: readonly A[],
  learned: readonly string[] = [],
): StatementAccountMatch<A> {
  const decide = (candidates: A[]): StatementAccountMatch<A> | null =>
    candidates.length === 1
      ? { kind: "matched", account: candidates[0]! }
      : candidates.length
        ? { kind: "ambiguous", candidates }
        : null;
  const descriptor = canonicalDescriptor(row.descriptor);
  const sourceAlias = (
    account: A,
    test: (alias: FinancialAccountSourceAlias) => boolean,
  ) =>
    account.sourceAliases.some(
      (alias) => alias.source === row.source && test(alias),
    );
  if (row.providerAccountId) {
    const scoped = decide(
      accounts.filter((account) =>
        sourceAlias(
          account,
          (alias) => alias.externalAccountId === row.providerAccountId,
        ),
      ),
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
      return { kind: "none", learnable: false };
  }
  const aliased = decide(
    accounts.filter((account) =>
      sourceAlias(
        account,
        (alias) => canonicalDescriptor(alias.alias) === descriptor,
      ),
    ),
  );
  if (aliased) return aliased;
  const last4 = descriptorLast4(row.descriptor);
  const network = networkFromDescriptor(row.descriptor);
  const holders = last4
    ? decide(
        accounts.filter(
          (account) =>
            (account.cardNumbers.some((card) => card.last4 === last4) ||
              account.sourceAliases.some(
                (alias) => descriptorLast4(alias.alias) === last4,
              )) &&
            !(
              network &&
              account.identity.kind === "credit_card" &&
              account.identity.network &&
              account.identity.network !== network
            ),
        ),
      )
    : null;
  if (holders) return holders;
  const taught = [...new Set(learned)];
  const live = accounts.filter((account) => taught.includes(account.id));
  if (taught.length === 1 && live.length === 1)
    return { kind: "matched", account: live[0]! };
  if (taught.length > 1) return { kind: "ambiguous", candidates: live };
  return { kind: "none", learnable: true };
}
