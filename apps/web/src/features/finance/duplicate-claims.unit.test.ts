import { describe, expect, it } from "vitest";

import { withoutSourceAlias } from "./duplicate-claims";

describe("duplicate claim removal", () => {
  it("removes only the exact source and account id pair from aliases", () => {
    const aliases = [
      { source: "bank-a", alias: "Card", externalAccountId: "acct-1" },
      { source: "bank-b", alias: "Card", externalAccountId: "acct-1" },
      { source: "bank-a", alias: "Other", externalAccountId: null },
    ];
    expect(
      withoutSourceAlias(aliases, {
        source: "bank-a",
        externalAccountId: "acct-1",
      }),
    ).toEqual([
      { source: "bank-b", alias: "Card", externalAccountId: "acct-1" },
      { source: "bank-a", alias: "Other", externalAccountId: null },
    ]);
  });
});
