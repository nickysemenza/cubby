import {
  buildFiltersFromManifest,
  compileFilterCodec,
  filterGetterFromColumnFilters,
} from "@cubby/schemas/entity-definitions/list-filters";
import {
  encodeFilterLiteral,
  FILTER_NONE,
  joinFilterList,
} from "@cubby/schemas/filter-sentinel-fields";
import { financialTransactionFiltersSchema } from "@cubby/schemas/financial-transaction";
import { eq, sql } from "drizzle-orm";
import { buildEntity } from "tooling/factories/build";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createFinancialAccount } from "~/domains/financial-account/server/repo/financial-account";
import { createLedgerParty } from "~/domains/ledger-party/server/repo/ledger-party";
import {
  findOrCreateVendor,
  readVendorById,
} from "~/domains/vendor/server/repo/vendor";
import { generatedEntityFilterCodecs } from "~/entity/generated/entity-filter-codecs.gen";
import { trimTextSql } from "~/server/db/computed/text-whitespace";
import { getDb } from "~/server/db/helpers/core";
import { expense } from "~/server/db/schema";

import { financialTransactionScaffold } from "./financial-transaction";
import {
  financialTransactionAccountOwnerSql,
  unmatchedPurchaseChargeSql,
} from "./unmatched-purchase-charge-sql";

const txFilterSpecs = generatedEntityFilterCodecs.financialTransaction;
const txFilterCodec = compileFilterCodec(txFilterSpecs);

/** Decode URL search params through the real list codec into server filters. */
function filtersFromUrlSearch(search: Record<string, string>) {
  const columnFilters = txFilterCodec.decode(search);
  const raw = buildFiltersFromManifest(
    txFilterSpecs,
    filterGetterFromColumnFilters(columnFilters),
  );
  return financialTransactionFiltersSchema.parse(raw);
}

describe("unmatched purchase charge filters", () => {
  const ctx = withTestDb();

  it("matches exact merchant, member, blank merchant, and exclusions identically to the shared SQL condition", async () => {
    const alex = (
      await createLedgerParty(
        ctx.db,
        buildEntity("ledgerParty", { name: "Alex Example", kind: "member" }),
        ctx.actor,
      )
    ).output;
    const sam = (
      await createLedgerParty(
        ctx.db,
        buildEntity("ledgerParty", { name: "Sam Example", kind: "member" }),
        ctx.actor,
      )
    ).output;

    const alexCard = (
      await createFinancialAccount(
        ctx.db,
        buildEntity("financialAccount", {
          name: "Alex Card",
          ledgerPartyId: alex.id,
          identity: { kind: "credit_card", network: "visa" },
        }),
        ctx.actor,
      )
    ).output;
    const alexBank = (
      await createFinancialAccount(
        ctx.db,
        buildEntity("financialAccount", {
          name: "Alex Checking",
          ledgerPartyId: alex.id,
          identity: { kind: "bank_account", accountType: "checking" },
        }),
        ctx.actor,
      )
    ).output;
    const samCard = (
      await createFinancialAccount(
        ctx.db,
        buildEntity("financialAccount", {
          name: "Sam Card",
          ledgerPartyId: sam.id,
          identity: { kind: "credit_card", network: "visa" },
        }),
        ctx.actor,
      )
    ).output;
    const householdCard = (
      await createFinancialAccount(
        ctx.db,
        buildEntity("financialAccount", {
          name: "Household Card",
          ledgerPartyId: null,
          identity: { kind: "credit_card", network: "visa" },
        }),
        ctx.actor,
      )
    ).output;

    const createCharge = (overrides: {
      accountId: typeof alexCard.id;
      merchant: string | null;
      status?: "posted" | "pending" | "void" | "expected";
      kind?: "purchase" | "refund";
      amount?: number;
      purchaseId?: typeof linkedPurchase.id | null;
    }) =>
      createRepoEntity(ctx, "financialTransaction", {
        accountId: overrides.accountId,
        merchant: overrides.merchant,
        kind: overrides.kind ?? "purchase",
        status: overrides.status ?? "posted",
        postedDate:
          (overrides.status ?? "posted") === "posted" ? "2026-03-10" : null,
        transactionDate: "2026-03-10",
        amount: overrides.amount ?? 25,
        ...(overrides.purchaseId ? { purchaseId: overrides.purchaseId } : {}),
      });

    const vendorId = await findOrCreateVendor(ctx.db, "Example Store");
    const vendor = await readVendorById(ctx.db, vendorId);
    const linkedPurchase = (
      await createRepoEntity(ctx, "purchase", {
        date: "2026-03-10",
        vendorId: vendor.id,
        orderId: "SYN-LINKED-1",
      })
    ).output;

    // 1. Exact merchant "Acme" for Alex (card + checking, trimmed match).
    const alexAcme1 = await createCharge({
      accountId: alexCard.id,
      merchant: "Acme",
      status: "posted",
      amount: 19,
    });
    const alexAcme2 = await createCharge({
      accountId: alexBank.id,
      merchant: "  Acme  ",
      status: "pending",
      amount: 31,
    });
    const alexAcmeTabNewline = await createCharge({
      accountId: alexCard.id,
      merchant: "\tAcme\n",
      status: "posted",
      amount: 21,
    });

    // 2. Similarly named merchant must not collide with exact "Acme".
    const alexAcmeMarket = await createCharge({
      accountId: alexCard.id,
      merchant: "Acme Market",
      status: "posted",
      amount: 42,
    });

    // 3. Void, expected, refund, purchase-allocated, and expense-booked charges must be excluded.
    await createCharge({
      accountId: alexCard.id,
      merchant: "Acme",
      status: "void",
      amount: 15,
    });
    await createCharge({
      accountId: alexCard.id,
      merchant: "Acme",
      status: "expected",
      amount: 16,
    });
    await createCharge({
      accountId: alexCard.id,
      merchant: "Acme",
      kind: "refund",
      status: "posted",
      amount: -12,
    });
    await createCharge({
      accountId: alexCard.id,
      merchant: "Acme",
      status: "posted",
      amount: 20,
      purchaseId: linkedPurchase.id,
    });

    const alexExpenseBooked = await createCharge({
      accountId: alexCard.id,
      merchant: "Acme",
      status: "posted",
      amount: 28,
    });
    const bookedExpense = await createRepoEntity(ctx, "expense", {
      date: "2026-03-10",
      name: "Booked synthetic item",
      trade: "other",
      costType: "materials",
      cost: 28,
      vendor: "Acme",
      orderId: null,
      future: false,
    });
    await getDb(ctx.db)
      .update(expense)
      .set({ bookingTransactionCode: alexExpenseBooked.output.id })
      .where(eq(expense.id, bookedExpense.entityId));

    // 4. Another member's charge at the same merchant.
    const samAcme = await createCharge({
      accountId: samCard.id,
      merchant: "Acme",
      status: "posted",
      amount: 55,
    });

    // 5. Blank / null / whitespace-only merchants (plus void blank and unowned blank).
    const alexBlankNull = await createCharge({
      accountId: alexCard.id,
      merchant: null,
      status: "posted",
      amount: 11,
    });
    const alexBlankEmpty = await createCharge({
      accountId: alexCard.id,
      merchant: "",
      status: "pending",
      amount: 12,
    });
    const alexBlankSpaces = await createCharge({
      accountId: alexBank.id,
      merchant: "   ",
      status: "posted",
      amount: 13,
    });
    const alexBlankTabNewline = await createCharge({
      accountId: alexCard.id,
      merchant: " \t\n ",
      status: "posted",
      amount: 13,
    });
    await createCharge({
      accountId: alexCard.id,
      merchant: null,
      status: "void",
      amount: 14,
    });
    const householdBlank = await createCharge({
      accountId: householdCard.id,
      merchant: null,
      status: "posted",
      amount: 17,
    });

    // 6. Merchant with a comma, verifying URL list escaping roundtrip.
    const alexCommaMerchant = await createCharge({
      accountId: alexCard.id,
      merchant: "Acme, Inc.",
      status: "posted",
      amount: 64,
    });

    // Aggregate row counts using the shared SQL condition that the overview worker imports.
    const { rows: groupedRows } = await getDb(ctx.db).execute<{
      merchant: string | null;
      owner: string | null;
      count: number;
    }>(sql`
      SELECT
        nullif(${trimTextSql(sql`t."merchant"`)}, '') AS merchant,
        ${financialTransactionAccountOwnerSql("t")} AS owner,
        count(*)::int AS count
      FROM "FinancialTransaction" t
      WHERE ${unmatchedPurchaseChargeSql("t")}
      GROUP BY 1, 2
    `);

    const countByGroup = new Map(
      groupedRows.map((row) => [
        `${row.merchant ?? "<null>"}|${row.owner ?? "<null>"}`,
        row.count,
      ]),
    );

    const cases = [
      {
        label:
          "Alex exact Acme (card + checking, trimmed spaces/tabs/newlines, excluding Market/void/expected/booked/linked/Sam)",
        merchant: "Acme",
        owner: alex.id,
        expectedIds: [
          alexAcme1.output.id,
          alexAcme2.output.id,
          alexAcmeTabNewline.output.id,
        ],
      },
      {
        label: "Alex similarly named Acme Market",
        merchant: "Acme Market",
        owner: alex.id,
        expectedIds: [alexAcmeMarket.output.id],
      },
      {
        label: "Sam exact Acme (another member)",
        merchant: "Acme",
        owner: sam.id,
        expectedIds: [samAcme.output.id],
      },
      {
        label: "Alex blank/null/whitespace merchant",
        merchant: null,
        owner: alex.id,
        expectedIds: [
          alexBlankNull.output.id,
          alexBlankEmpty.output.id,
          alexBlankSpaces.output.id,
          alexBlankTabNewline.output.id,
        ],
      },
      {
        label: "Unowned/household blank merchant",
        merchant: null,
        owner: null,
        expectedIds: [householdBlank.output.id],
      },
      {
        label: "Alex merchant containing comma",
        merchant: "Acme, Inc.",
        owner: alex.id,
        expectedIds: [alexCommaMerchant.output.id],
      },
    ] as const;

    for (const testCase of cases) {
      const expectedRowCount =
        countByGroup.get(
          `${testCase.merchant ?? "<null>"}|${testCase.owner ?? "<null>"}`,
        ) ?? 0;
      expect(expectedRowCount).toBe(testCase.expectedIds.length);

      const urlSearch = {
        unmatchedPurchaseCharge: "true",
        merchantExact: testCase.merchant
          ? joinFilterList([encodeFilterLiteral(testCase.merchant)])
          : FILTER_NONE,
        accountOwner: testCase.owner ?? FILTER_NONE,
      };
      const filters = filtersFromUrlSearch(urlSearch);
      const listed = await financialTransactionScaffold.read(ctx.db, {
        filters,
        sorts: [],
        pagination: { pageIndex: 0, pageSize: 50 },
      });

      expect(listed.count).toBe(expectedRowCount);
      expect(listed.data.map((row) => row.id).sort()).toEqual(
        [...testCase.expectedIds].sort(),
      );
    }
  });
});
