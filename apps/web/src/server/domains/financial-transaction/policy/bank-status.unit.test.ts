import type { FinancialTransactionStatus } from "@cubby/schemas/financial-transaction-fields";
import { describe, expect, it } from "vitest";

import { fillBankPostedDate, promoteBankStatus } from "./bank-status";

describe("promoteBankStatus", () => {
  const progression = ["expected", "observed", "pending", "posted"] as const;

  it.each(progression)(
    "keeps the furthest status when starting at %s",
    (current) => {
      for (const incoming of progression) {
        const expected =
          progression[
            Math.max(
              progression.indexOf(current),
              progression.indexOf(incoming),
            )
          ];
        expect(promoteBankStatus(current, incoming)).toBe(expected);
      }
    },
  );

  it.each<FinancialTransactionStatus | null | undefined>([
    ...progression,
    "void",
    null,
    undefined,
  ])("keeps void with incoming status %s", (incoming) => {
    expect(promoteBankStatus("void", incoming)).toBe("void");
  });

  it.each(["void", null, undefined] as const)(
    "ignores incoming status %s for an active transaction",
    (incoming) => {
      expect(promoteBankStatus("pending", incoming)).toBe("pending");
    },
  );
});

describe("fillBankPostedDate", () => {
  const date = "2026-03-10";

  it("fills a missing posted date only when the transaction is posted", () => {
    expect(fillBankPostedDate("posted", null, date)).toBe(date);
    expect(fillBankPostedDate("pending", null, date)).toBeNull();
    expect(fillBankPostedDate("void", null, date)).toBeNull();
  });

  it("keeps an existing date and leaves missing evidence alone", () => {
    expect(fillBankPostedDate("posted", date, "2026-03-11")).toBe(date);
    expect(fillBankPostedDate("posted", null, null)).toBeNull();
  });
});
