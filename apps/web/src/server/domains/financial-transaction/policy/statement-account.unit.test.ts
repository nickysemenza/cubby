import { describe, expect, it } from "vitest";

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
});
const outcome = (match: ReturnType<typeof matchStatementAccount>) =>
  match.kind === "matched"
    ? match.account.id
    : match.kind === "ambiguous"
      ? match.candidates.map((candidate) => candidate.id)
      : null;

describe("matchStatementAccount", () => {
  it("decides only a unique account and holds a last four two members share", () => {
    // An unknown provider id falls back to the alias; NFKC folds the no-break space.
    expect(
      outcome(
        matchStatementAccount(
          row(`Sample${NBSP}Rewards (...7001)`, "p-1"),
          accounts,
        ),
      ),
    ).toBe("alex-card");
    expect(
      outcome(matchStatementAccount(row("Travel Card ...8002"), accounts)),
    ).toBe("travel-card");
    expect(
      outcome(matchStatementAccount(row("Other Card ...7001"), accounts)),
    ).toEqual(["alex-card", "sam-card"]);
    expect(
      outcome(
        matchStatementAccount(row("CREDIT CARD"), accounts, ["sam-card"]),
      ),
    ).toBe("sam-card");
    expect(
      outcome(
        matchStatementAccount(row("CREDIT CARD"), accounts, [
          "sam-card",
          "alex-card",
        ]),
      ),
    ).toEqual(["alex-card", "sam-card"]);
  });
});
