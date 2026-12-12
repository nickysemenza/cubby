import { describe, expect, it } from "vite-plus/test";

import { matchStatementAccount } from "./statement-account";

const card = (last4: string) => ({
  last4,
  kind: "primary" as const,
  validFrom: null,
  validTo: null,
  note: null,
});
const account = (
  id: string,
  last4: string,
  aliases: {
    source: string;
    alias: string;
    externalAccountId: string | null;
  }[],
) => ({
  id,
  identity: { kind: "credit_card" as const, network: null },
  cardNumbers: [card(last4)],
  sourceAliases: aliases,
});
const NBSP = String.fromCharCode(0xa0);
// Two members each hold a card ending 7001; one card ends 8002.
const accounts = [
  account("alex-card", "7001", [
    {
      source: "monarch",
      alias: "Sample Rewards (...7001)",
      externalAccountId: null,
    },
  ]),
  account("sam-card", "7001", []),
  account("travel-card", "8002", []),
];
const row = (descriptor: string, providerAccountId: string | null = null) => ({
  source: "monarch",
  descriptor,
  providerAccountId,
  date: "2026-09-01",
});
const outcome = (match: ReturnType<typeof matchStatementAccount>) =>
  match.kind === "matched"
    ? match.account.id
    : match.kind === "ambiguous"
      ? match.candidates.map((candidate) => candidate.id)
      : null;

describe("matchStatementAccount", () => {
  it("decides only a unique account and holds a last four two members share", () => {
    // NFKC folds the no-break space, including the narrow variant.
    expect(
      outcome(
        matchStatementAccount(row(`Sample${NBSP}Rewards (...7001)`), accounts),
      ),
    ).toBe("alex-card");
    // A providerAccountId not registered yet still resolves a unique descriptor
    // alias whose externalAccountId is null when no conflicting external id exists.
    expect(
      outcome(
        matchStatementAccount(
          row("Sample\u202FRewards (...7001)", "p-1"),
          accounts,
        ),
      ),
    ).toBe("alex-card");
    // A unique last four without institution and card-type evidence is only
    // a candidate.
    expect(
      outcome(matchStatementAccount(row("Travel Card ...8002"), accounts)),
    ).toEqual(["travel-card"]);
    expect(
      outcome(matchStatementAccount(row("Other Card ...7001"), accounts)),
    ).toEqual(["alex-card", "sam-card"]);
    const identified = [
      account("alex-card", "7001", [
        {
          source: "monarch",
          alias: "Sample Rewards (...7001)",
          externalAccountId: "p-1",
        },
      ]),
      account("sam-card", "7001", [
        {
          source: "monarch",
          alias: "Sample Rewards (...7001)",
          externalAccountId: "p-2",
        },
      ]),
    ];
    expect(
      outcome(
        matchStatementAccount(
          row("Sample Rewards (...7001)", "p-1"),
          identified,
        ),
      ),
    ).toBe("alex-card");
    expect(
      outcome(
        matchStatementAccount(
          row("Sample Rewards (...7001)", "p-2"),
          identified,
        ),
      ),
    ).toBe("sam-card");
    // Another providerAccountId on a descriptor already claimed by a different
    // externalAccountId triggers the conflict guard and refuses to match.
    expect(
      matchStatementAccount(row("Sample Rewards (...7001)", "p-3"), identified),
    ).toEqual({ kind: "none", conflict: true });
    expect(
      outcome(
        matchStatementAccount(row("Sample Rewards (...7001)"), identified),
      ),
    ).toEqual(["alex-card", "sam-card"]);
    // A CSV row with no provider account id still matches a unique API-synced
    // alias carrying the same descriptor.
    expect(
      outcome(
        matchStatementAccount(row("Sample Rewards (...7001)"), [
          identified[0]!,
        ]),
      ),
    ).toBe("alex-card");
  });

  it("matches Monarch checking, savings, and credit card descriptors across punctuation, case, duplicate aliases, and last4", () => {
    const checking = {
      id: "prime-checking",
      name: "Prime Checking",
      identity: {
        kind: "bank_account" as const,
        accountType: "checking" as const,
      },
      cardNumbers: [card("4779")],
      sourceAliases: [
        {
          source: "monarch",
          alias: "Prime Checking (4779)",
          externalAccountId: null,
        },
        // Defensive duplicate entry should not break matching.
        {
          source: "monarch",
          alias: "prime  checking (4779)",
          externalAccountId: null,
        },
      ],
      institutions: ["Sample Bank"],
    };
    const savings = {
      id: "time-account",
      name: "Time Account (...4460)",
      identity: {
        kind: "bank_account" as const,
        accountType: "savings" as const,
      },
      cardNumbers: [],
      sourceAliases: [],
      institutions: ["Sample Bank"],
    };
    const creditCard = {
      id: "rewards-card",
      name: "Credit Card",
      identity: { kind: "credit_card" as const, network: "visa" as const },
      cardNumbers: [card("2505")],
      sourceAliases: [],
      institutions: ["Sample Bank"],
    };
    const roster = [checking, savings, creditCard];

    // Punctuation-tolerant descriptor alias match with an unregistered providerAccountId.
    expect(
      outcome(
        matchStatementAccount(
          row("PRIME  CHECKING (...4779)", "monarch-chk-1"),
          roster,
        ),
      ),
    ).toBe("prime-checking");

    // Bank account last4 + account-kind/name match via account name suffix (no alias yet).
    expect(
      outcome(
        matchStatementAccount(
          row("Time Account (...4460)", "monarch-sav-1"),
          roster,
        ),
      ),
    ).toBe("time-account");

    // Credit card last4 + account-kind/name match for Monarch "CREDIT CARD (...2505)".
    expect(
      outcome(
        matchStatementAccount(
          row("CREDIT CARD (...2505)", "monarch-cc-1"),
          roster,
        ),
      ),
    ).toBe("rewards-card");

    // Conflict guard fires even across punctuation differences.
    const claimedChecking = {
      ...checking,
      sourceAliases: [
        {
          source: "monarch",
          alias: "Prime Checking (4779)",
          externalAccountId: "monarch-chk-existing",
        },
      ],
    };
    expect(
      matchStatementAccount(
        row("Prime Checking (...4779)", "monarch-chk-different"),
        [claimedChecking],
      ),
    ).toEqual({ kind: "none", conflict: true });
  });

  // A new unregistered card ending 4321 must not land on the only stored
  // account whose old card ended 4321.
  it("decides a last four only from a card in force with institution and card-type evidence", () => {
    const issued = {
      id: "old-card",
      identity: { kind: "credit_card" as const, network: "visa" as const },
      cardNumbers: [
        {
          ...card("4321"),
          kind: "physical_card" as const,
          validTo: "2025-12-31",
        },
      ],
      sourceAliases: [],
      institutions: ["Sample Bank"],
    };
    expect(
      outcome(matchStatementAccount(row("Sample Bank Visa ...4321"), [issued])),
    ).toBeNull();
    const current = {
      ...issued,
      id: "current-card",
      cardNumbers: [card("4321")],
    };
    expect(
      outcome(
        matchStatementAccount(row("Sample Bank Visa ...4321"), [current]),
      ),
    ).toBe("current-card");
    expect(
      outcome(
        matchStatementAccount(row("Sample Bank Visa ...4321\nReference 9876"), [
          current,
        ]),
      ),
    ).toBe("current-card");
    expect(
      outcome(matchStatementAccount(row("Other Visa ...4321"), [current])),
    ).toEqual(["current-card"]);
  });

  // Aggregators label a card with a product name and no network word, and a
  // second aggregator may not have its own alias registered yet.
  describe("corroborates a last four from the account's name or another source's label", () => {
    const sampleCard = {
      id: "sample-card",
      name: "Sample Issuer Sample Card ····4321",
      identity: { kind: "credit_card" as const, network: "amex" as const },
      cardNumbers: [
        { ...card("9876"), validTo: "2024-10-31" },
        { ...card("4321"), validFrom: "2024-11-01" },
      ],
      sourceAliases: [
        {
          source: "monarch",
          alias: "Sample Card® (...4321)",
          externalAccountId: "m-1",
        },
      ],
      institutions: ["Sample Issuer"],
    };
    const everyday = {
      id: "everyday",
      name: "Everyday Account",
      identity: {
        kind: "bank_account" as const,
        accountType: "checking" as const,
      },
      cardNumbers: [card("5555")],
      sourceAliases: [
        {
          source: "monarch",
          alias: "Everyday Account (...5555)",
          externalAccountId: null,
        },
      ],
      institutions: ["Sample Bank"],
    };
    const sweep = {
      id: "sweep",
      name: "Brokerage Sweep",
      identity: { kind: "other" as const },
      cardNumbers: [],
      sourceAliases: [
        {
          source: "monarch",
          alias: "BROKERAGE SWEEP (...6666)",
          externalAccountId: null,
        },
      ],
      institutions: ["Sample Broker"],
    };
    const roster = [sampleCard, everyday, sweep];
    const copilot = (descriptor: string, date = "2026-09-01") => ({
      source: "copilot",
      descriptor,
      providerAccountId: null,
      date,
    });

    it("matches a product-named card with no network or credit-card word", () => {
      const match = matchStatementAccount(
        copilot("Sample Card® (...4321)"),
        roster,
      );
      expect(outcome(match)).toBe("sample-card");
      expect(match).toMatchObject({ rule: "card_last_four" });
      // Trademark and punctuation drift still share the base.
      expect(
        outcome(matchStatementAccount(copilot("SAMPLE CARD™ ...4321"), roster)),
      ).toBe("sample-card");
    });

    it("accepts another source's exact label across the card's validity window", () => {
      // The aggregator labels the whole history with today's card ending.
      expect(
        outcome(
          matchStatementAccount(
            copilot("Sample Card® (...4321)", "2022-04-15"),
            roster,
          ),
        ),
      ).toBe("sample-card");
      // Without that label, an ending outside its window proves nothing.
      expect(
        outcome(
          matchStatementAccount(
            copilot("Sample Card Plus (...4321)", "2022-04-15"),
            [{ ...sampleCard, sourceAliases: [] }],
          ),
        ),
      ).toBeNull();
    });

    it("matches bank and other accounts whose descriptor names no account type", () => {
      expect(
        outcome(
          matchStatementAccount(copilot("Everyday Account (...5555)"), roster),
        ),
      ).toBe("everyday");
      expect(
        outcome(
          matchStatementAccount(copilot("Brokerage Sweep ...6666"), roster),
        ),
      ).toBe("sweep");
    });

    it("still holds a bare last four, a shared ending, and a digitless label", () => {
      // The ending alone, with an unrelated name, stays a candidate.
      expect(
        outcome(
          matchStatementAccount(copilot("Unrelated Card (...4321)"), roster),
        ),
      ).toEqual(["sample-card"]);
      // Two accounts carrying the same base and ending: a member decides.
      const twin = {
        ...sampleCard,
        id: "twin-card",
        sourceAliases: [
          {
            source: "monarch",
            alias: "Sample Card® (...4321)",
            externalAccountId: "m-2",
          },
        ],
      };
      expect(
        outcome(
          matchStatementAccount(copilot("Sample Card® (...4321)"), [
            sampleCard,
            twin,
          ]),
        ),
      ).toEqual(["sample-card", "twin-card"]);
      // Another source's generic label without an ending never decides.
      const savings = {
        id: "savings",
        name: "Savings",
        identity: {
          kind: "bank_account" as const,
          accountType: "savings" as const,
        },
        cardNumbers: [],
        sourceAliases: [
          { source: "monarch", alias: "Savings", externalAccountId: null },
        ],
      };
      expect(
        outcome(matchStatementAccount(copilot("Savings"), [savings])),
      ).toBeNull();
      // The same-source conflict guard still wins over corroboration.
      expect(
        matchStatementAccount(
          {
            source: "monarch",
            descriptor: "Sample Card® (...4321)",
            providerAccountId: "m-3",
            date: "2026-09-01",
          },
          roster,
        ),
      ).toEqual({ kind: "none", conflict: true });
    });
  });
});
