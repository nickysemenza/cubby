import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, eq, isNull, lt } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { insertPurchaseEventRows } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import * as financialBooking from "~/domains/purchase-money/server/repo/financial-booking";
import { getDb } from "~/server/db/helpers/core";
import { financialTransactionAllocation } from "~/server/db/schema";
import {
  insertManyWithShortcode,
  insertWithShortcode as insert,
} from "~/server/generic/shortcode/repo/shortcode-utils";

import {
  convergeP2pReimbursementsPage,
  convergeRefundsPage,
} from "./converge-finance-duplicates";

describe("finance credit convergence", () => {
  const ctx = withTestDb();

  it.each([
    { kind: "refund", converge: convergeRefundsPage },
    { kind: "income", converge: convergeP2pReimbursementsPage },
  ] as const)(
    "pages same-day $kind credits past refused bookings",
    async ({ kind, converge }) => {
      const purchaseDate = "2026-10-01";
      const creditDate = "2026-10-05";
      const merchant = "Synthetic lodge";
      const account = await createRepoIdentity(ctx, "financialAccount", {
        name: "Synthetic wallet",
        identity: { kind: kind === "income" ? "stored_value" : "cash" },
      });
      const vendor = await insert(ctx.db, "vendor", { name: merchant });
      const order = await insert(ctx.db, "purchase", {
        vendorId: vendor.id,
        date: purchaseDate,
      });
      // Leave enough paid capacity for every matching refund on the page.
      const charge = await insert(ctx.db, "financialTransaction", {
        accountId: account.entityId,
        amount: 10000n,
        kind: "purchase",
        status: "posted",
        postedDate: purchaseDate,
        merchant,
      });
      await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
        transactionId: charge.id,
        purchaseId: order.id,
        amountMinor: 10000n,
      });
      await insert(ctx.db, "expense", {
        purchaseId: order.id,
        date: purchaseDate,
        name: merchant,
        cost: 10000n,
        costType: "services",
        lineKind: "principal",
        economicRole: "vendor",
        lineBasis: "allocation",
        trade: "other",
        bookingTransactionCode: charge.shortcode,
      });

      // Fixed UUID order puts every matching credit beyond the first 200 rows.
      const credits = await insertManyWithShortcode(
        ctx.db,
        "financialTransaction",
        Array.from({ length: 210 }, (_, index) => ({
          id: parseEntityId(
            "financialTransaction",
            `7bcc2ec5-0db6-4049-b462-${index.toString(16).padStart(12, "0")}`,
          ),
          accountId: account.entityId,
          amount: -500n,
          kind,
          status: "posted" as const,
          postedDate: creditDate,
          merchant: index < 200 ? null : merchant,
          notes: index < 200 ? null : "Robin Example — Synthetic lodge",
        })),
      );
      const refused = credits.slice(200, 209).map((row) => row.shortcode);
      const valid = credits[209]!;
      const book = financialBooking.bookFinancialTransaction;
      const spy = vi
        .spyOn(financialBooking, "bookFinancialTransaction")
        .mockImplementation(async (db, input, actor) => {
          if (refused.some((code) => code === input.transactionId)) {
            throw new Error("Synthetic booking refusal");
          }
          return book(db, input, actor);
        });
      const attempted = () =>
        spy.mock.calls.map(([, input]) => input.transactionId);

      try {
        const first = await converge(ctx.db);
        expect(first).toEqual({
          booked: 0,
          skipped: 0,
          remaining: 0,
          next: `${creditDate}:${credits[199]!.id}`,
        });
        expect(attempted()).toEqual([]);

        const second = await converge(ctx.db, { after: first.next });
        expect(second).toEqual({
          booked: 0,
          skipped: 8,
          remaining: 2,
          next: `${creditDate}:${credits[207]!.id}`,
        });
        expect(attempted()).toEqual(refused.slice(0, 8));

        expect(await converge(ctx.db, { after: second.next })).toEqual({
          booked: 1,
          skipped: 1,
          remaining: 0,
          next: null,
        });
        expect(attempted()).toEqual([...refused, valid.shortcode]);

        spy.mockClear();
        // Replaying the same cursor can retry the refusal, but must skip the
        // already booked credit.
        expect(await converge(ctx.db, { after: second.next })).toEqual({
          booked: 0,
          skipped: 1,
          remaining: 0,
          next: null,
        });
        expect(attempted()).toEqual(refused.slice(8));
      } finally {
        spy.mockRestore();
      }

      const allocation = financialTransactionAllocation;
      expect(
        await getDb(ctx.db)
          .select({
            transactionId: allocation.transactionId,
            amountMinor: allocation.amountMinor,
          })
          .from(allocation)
          .where(
            and(
              eq(allocation.purchaseId, order.id),
              lt(allocation.amountMinor, 0n),
              isNull(allocation.deletedAt),
            ),
          ),
      ).toEqual([{ transactionId: valid.id, amountMinor: -500n }]);
    },
  );
});
