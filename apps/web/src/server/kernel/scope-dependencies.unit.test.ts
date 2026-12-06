import { HELD_BASELINE_INPUT } from "@cubby/schemas/kernel/stage";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vitest";

import type { SourceRef } from "./define";
import { acceptedContentKey } from "./reads";
import { publishedScopeDependencyKeys } from "./scope-dependencies";

const reads: SourceRef[] = [
  fromPartial({
    type: "table",
    name: "Vendor",
    indexes: [
      { name: "vendor.merchant", sharedLookup: true },
      {
        name: "financialAccount.transferName",
        routesUntilAccepted: "financialTransaction",
      },
      { name: "bankEvent.own" },
    ],
  }),
];

const keys = [
  "row:BankEvent:synthetic-1",
  "decision:bankEvent:synthetic-1",
  "answer:synthetic-hash",
  "index:bankEvent.own:synthetic",
  "table:Vendor",
  "index:vendor.merchant:synthetic-merchant",
  acceptedContentKey("index:vendor.merchant:synthetic-merchant"),
  "index:financialAccount.transferName:synthetic-account",
];
const own = keys.slice(0, 5);

describe("published scope dependencies", () => {
  it("drops shared-lookup and routing edges once a scope settles accepted", () => {
    expect(
      publishedScopeDependencyKeys(reads, keys, { accepted: true, gaps: [] }),
    ).toEqual(own);
  });

  it("treats a drift-only gap as settled", () => {
    expect(
      publishedScopeDependencyKeys(reads, keys, {
        accepted: true,
        gaps: [{ input: HELD_BASELINE_INPUT }],
      }),
    ).toEqual(own);
  });

  it("keeps every edge while a gap is open or nothing is accepted", () => {
    expect(
      publishedScopeDependencyKeys(reads, keys, {
        accepted: true,
        gaps: [{ input: "Which vendor is this?" }],
      }),
    ).toEqual(keys);
    expect(
      publishedScopeDependencyKeys(reads, keys, { accepted: false, gaps: [] }),
    ).toEqual(keys);
  });
});
