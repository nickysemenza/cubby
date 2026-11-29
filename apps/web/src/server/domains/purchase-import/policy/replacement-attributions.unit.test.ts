import { describe, expect, it } from "vitest";

import { boundReplacementAttributions } from "./replacement-attributions";

describe("bound replacement attributions", () => {
  it("keeps each passenger's ticket with that passenger and holds an ambiguous split", () => {
    const allocation = (
      expenseId: string,
      role: "beneficiary" | "funder",
      party: string,
    ) => ({
      expenseId,
      role,
      ledgerPartyId: party,
      allocationKey: party,
      cents: 30_000n,
    });
    const input = {
      expenses: [
        { expenseId: "EXP-A", costMinor: 30_000n },
        { expenseId: "EXP-B", costMinor: 30_000n },
      ],
      allocations: [
        allocation("EXP-A", "beneficiary", "LPA-A"),
        allocation("EXP-A", "funder", "LPA-A"),
        allocation("EXP-B", "beneficiary", "LPA-B"),
        allocation("EXP-B", "funder", "LPA-A"),
      ],
    };
    // Equal fares; the source lists the second passenger first.
    const rows = boundReplacementAttributions({
      ...input,
      lines: [
        { amountMinor: 30_000n, expenseId: "EXP-B" },
        { amountMinor: 30_000n, expenseId: "EXP-A" },
      ],
    });
    expect(
      rows?.map(({ lineIndex, role, partyCode, amountMinor }) => [
        lineIndex,
        role,
        partyCode,
        amountMinor,
      ]),
    ).toEqual([
      [0, "beneficiary", "LPA-B", 30_000n],
      [0, "funder", "LPA-A", 30_000n],
      [1, "beneficiary", "LPA-A", 30_000n],
      [1, "funder", "LPA-A", 30_000n],
    ]);
    // Neither line conserves its Expense, so which fare is whose is unknown.
    expect(
      boundReplacementAttributions({
        ...input,
        lines: [
          { amountMinor: 32_000n, expenseId: "EXP-B" },
          { amountMinor: 28_000n, expenseId: "EXP-A" },
        ],
      }),
    ).toBeNull();
  });
});
