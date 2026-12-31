import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";

import { readVendorAccountOverview } from "./vendor-account-overview";

describe("vendor account overview unmatched charge matching", () => {
  const ctx = withTestDb();

  it("matches Unicode vendor names with compactStatementMerchantKey and never matches empty keys", async () => {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const bankAccount = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Card",
      ledgerPartyId: member.id,
      identity: { kind: "credit_card", network: "visa" },
    });

    const unicodeVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "東京珈琲",
    });
    const unicodeAccount = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: unicodeVendor.id,
      ledgerPartyId: member.id,
    });

    const punctVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "---",
    });
    const punctAccount = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: punctVendor.id,
      ledgerPartyId: member.id,
    });

    for (const [merchant, amount] of [
      ["東京 珈琲", 1100n],
      ["東京・珈琲", 1200n],
      ["大阪茶屋", 1300n],
      // Postgres drops this numeral; it still names a different store.
      ["東京珈琲Ⅲ", 1350n],
      ["***", 1400n],
      ["", 1500n],
      [null, 1600n],
    ] as const) {
      await seedBankTransaction(ctx.db, {
        accountId: bankAccount.id,
        amount,
        merchant,
        kind: "purchase",
        status: "posted",
        transactionDate: "2026-09-02",
      });
    }

    const unicodeOverview = await readVendorAccountOverview(
      ctx.db,
      ctx.actor,
      parseShortcodeFor("vendorAccount", unicodeAccount.shortcode),
    );
    expect(unicodeOverview.payments).toMatchObject({
      unmatchedChargeCount: 2,
      unmatchedTotalCents: 2300,
    });

    const punctOverview = await readVendorAccountOverview(
      ctx.db,
      ctx.actor,
      parseShortcodeFor("vendorAccount", punctAccount.shortcode),
    );
    expect(punctOverview.payments).toMatchObject({
      unmatchedChargeCount: 0,
      unmatchedTotalCents: 0,
    });
  });
});
