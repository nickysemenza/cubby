import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import { createTestRequestContext } from "~/server/testing/request-context";

import { financialTransactionScaffold } from "./financial-transaction";

describe("financialTransaction effectiveDate", () => {
  const ctx = withTestDb();

  it("coalesces postedDate over transactionDate across full reads, narrow projections, and sorting", async () => {
    const member = (
      await createRepoEntity(ctx, "ledgerParty", {
        name: "Alex",
        kind: "member",
      })
    ).output;
    const account = (
      await createRepoEntity(ctx, "financialAccount", {
        name: "Everyday Card",
        ledgerPartyId: member.id,
        identity: { kind: "credit_card", network: "visa" },
      })
    ).output;

    const txPostedOnly = (
      await createRepoEntity(ctx, "financialTransaction", {
        accountId: account.id,
        kind: "purchase",
        status: "posted",
        amount: 120,
        transactionDate: null,
        postedDate: "2026-04-15",
        merchant: "Posted Only Co",
      })
    ).output;

    const txTransactionOnly = (
      await createRepoEntity(ctx, "financialTransaction", {
        accountId: account.id,
        kind: "purchase",
        status: "observed",
        amount: 85,
        transactionDate: "2026-04-12",
        postedDate: null,
        merchant: "Observed Only Co",
      })
    ).output;

    const txBothDates = (
      await createRepoEntity(ctx, "financialTransaction", {
        accountId: account.id,
        kind: "purchase",
        status: "posted",
        amount: 60,
        transactionDate: "2026-04-08",
        postedDate: "2026-04-10",
        merchant: "Both Dates Co",
      })
    ).output;

    const txUndated = (
      await createRepoEntity(ctx, "financialTransaction", {
        accountId: account.id,
        kind: "purchase",
        status: "expected",
        amount: 40,
        transactionDate: null,
        postedDate: null,
        merchant: "Expected Charge Co",
      })
    ).output;

    expect(txPostedOnly.effectiveDate).toBe("2026-04-15");
    expect(txTransactionOnly.effectiveDate).toBe("2026-04-12");
    expect(txBothDates.effectiveDate).toBe("2026-04-10");
    expect(txUndated.effectiveDate).toBeNull();

    // Full read sorted by effectiveDate desc puts posted-only, observed-only, both-dates in unified chronological order, undated last.
    const sorted = await financialTransactionScaffold.read(ctx.db, {
      filters: {},
      sorts: [{ orderBy: "effectiveDate", direction: "desc" }],
      pagination: { pageIndex: 0, pageSize: 20 },
    });
    expect(sorted.data.map((row) => [row.id, row.effectiveDate])).toEqual([
      [txPostedOnly.id, "2026-04-15"],
      [txTransactionOnly.id, "2026-04-12"],
      [txBothDates.id, "2026-04-10"],
      [txUndated.id, null],
    ]);

    // Narrow list projection selecting only effectiveDate still computes it in SQL without requiring postedDate/transactionDate.
    const narrow = await executeEntity(
      entityKernelContextSchema.parse(createTestRequestContext(ctx.db)),
      {
        action: "list",
        entity: "financialTransaction",
        filters: {},
        sort: [{ orderBy: "effectiveDate", direction: "asc" }],
        fields: ["effectiveDate"],
        pagination: { pageIndex: 0, pageSize: 20 },
      },
    );
    if (narrow.action !== "list") throw new Error("Expected list response");
    expect(
      narrow.items.map((item) => {
        const outcome =
          item.fields.effectiveDate?.result.kind === "live"
            ? item.fields.effectiveDate.result.decision.outcome
            : undefined;
        return [item.id, outcome?.kind === "value" ? outcome.value : null];
      }),
    ).toEqual([
      [txBothDates.id, "2026-04-10"],
      [txTransactionOnly.id, "2026-04-12"],
      [txPostedOnly.id, "2026-04-15"],
      [txUndated.id, null],
    ]);
  });
});
