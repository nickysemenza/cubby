import type { FinancialTransactionStatus } from "@cubby/schemas/financial-transaction-fields";
import { describe, expect, it } from "vite-plus/test";

import {
  isAuthorizationHold,
  promoteBankStatus,
  resolveBankPostedDate,
} from "./bank-status";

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

describe("resolveBankPostedDate", () => {
  const pendingDate = "2026-03-10";
  const postedDate = "2026-03-12";

  it("replaces a stale pending-era postedDate when promoting to posted", () => {
    expect(
      resolveBankPostedDate({
        currentStatus: "pending",
        incomingStatus: "posted",
        currentPostedDate: pendingDate,
        incomingPostedDate: postedDate,
      }),
    ).toBe(postedDate);
    expect(
      resolveBankPostedDate({
        currentStatus: "pending",
        incomingStatus: "posted",
        currentPostedDate: pendingDate,
        incomingPostedDate: postedDate,
        preferCurrentOnEqual: true,
      }),
    ).toBe(postedDate);
  });

  it("never lets a pending or null-status observation overwrite a posted date", () => {
    expect(
      resolveBankPostedDate({
        currentStatus: "posted",
        incomingStatus: "pending",
        currentPostedDate: postedDate,
        incomingPostedDate: pendingDate,
      }),
    ).toBe(postedDate);
    expect(
      resolveBankPostedDate({
        currentStatus: "posted",
        incomingStatus: null,
        currentPostedDate: postedDate,
        incomingPostedDate: pendingDate,
      }),
    ).toBe(postedDate);
  });

  it("accepts a bank-corrected postedDate on refresh, while keeping keeper date on equal merge", () => {
    expect(
      resolveBankPostedDate({
        currentStatus: "posted",
        incomingStatus: "posted",
        currentPostedDate: pendingDate,
        incomingPostedDate: postedDate,
      }),
    ).toBe(postedDate);
    expect(
      resolveBankPostedDate({
        currentStatus: "posted",
        incomingStatus: "posted",
        currentPostedDate: pendingDate,
        incomingPostedDate: postedDate,
        preferCurrentOnEqual: true,
      }),
    ).toBe(pendingDate);
  });

  it("records a statement postedDate on non-posted observations and preserves void", () => {
    expect(
      resolveBankPostedDate({
        currentStatus: "observed",
        incomingStatus: null,
        currentPostedDate: null,
        incomingPostedDate: postedDate,
      }),
    ).toBe(postedDate);
    expect(
      resolveBankPostedDate({
        currentStatus: "void",
        incomingStatus: "posted",
        currentPostedDate: null,
        incomingPostedDate: postedDate,
      }),
    ).toBeNull();
  });
});

describe("isAuthorizationHold", () => {
  it.each([
    ["UBER * PENDING SYNTHETIC CITY", true],
    ["\tUBER * PENDING", true],
    ["\u00a0UBER * PENDING", true],
    ["\nAPPLE PAY UBER * PENDING", true],
    ["UBR* PENDING.UBER.COM", true],
    ["AplPay UBER *PENDING", true],
    ["APPLE PAY UBER * PENDING", true],
    ["UBER *TRIP SYNTHETIC CITY", false],
    ["PENDING PAYMENT", false],
    ["SYNTHETIC UBER * PENDING", false],
    [null, false],
  ])("reads %s as %s", (description, hold) => {
    expect(isAuthorizationHold(description)).toBe(hold);
  });
});
