import { parseEntityId, purchaseShortcode } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { publishEmailLinkDecision } from "~/domains/email/server/repo/email-link-write";
import { convergeFinanceDuplicatesPage } from "~/domains/financial-transaction/server/operations/converge-finance-duplicates";
import { insertPurchaseEventRows } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { syntheticRetainedMail } from "~/domains/purchase-import/server/service/gmail/retained-mail.fixtures";
import { readPurchaseBookings } from "~/domains/purchase/server/repo/booking-fold";
import { getDb } from "~/server/db/helpers/core";
import {
  orderMailEvent,
  externalSource,
  ledgerSourceClaim,
  purchase,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { insertWithShortcode as insert } from "~/server/generic/shortcode/repo/shortcode-utils";

import * as splitRepo from "./split-order-payments";
import {
  completeSplitPayments,
  splitOrderPayments,
} from "./split-order-payments";

describe("split order payments", () => {
  const ctx = withTestDb();
  it("rejects partial, contested, mixed-account and overfull sets", () => {
    const a = {
      target: "one",
      donor: "a",
      transaction: "first",
      account: "bank",
      amount: "4000",
      items: ["4000", "4000"],
      eligible: true,
    };
    const b = { ...a, donor: "b", transaction: "second" };
    expect(completeSplitPayments([a, b])).toHaveLength(1);
    for (const rows of [
      [a],
      [a, a],
      [a, b, { ...a, target: "two" }],
      [a, { ...b, account: "other" }],
      [a, { ...b, eligible: false }],
      [a, b, { ...b, transaction: "third" }],
    ])
      expect(completeSplitPayments(rows)).toEqual([]);
  });
  it.each([
    { claimed: true, failures: 0 },
    { claimed: false, failures: 0 },
    { claimed: false, failures: 6 },
    { claimed: false, failures: 9 },
  ])(
    "protects claims ($claimed) and advances past $failures refusals",
    async ({ claimed, failures }) => {
      const party = await insert(ctx.db, "ledgerParty", {
        name: "Synthetic buyer",
        kind: "member",
        userId: ctx.actor.userId,
      });
      const account = await createRepoIdentity(ctx, "financialAccount", {
        name: "Synthetic wallet",
        identity: { kind: "cash" },
      });
      const vendor = await insert(ctx.db, "vendor", {
        name: "Synthetic airline",
      });
      const date = "2026-10-01";
      const orderId = "SYNTHETIC-TICKETS";
      const order = await insert(ctx.db, "purchase", {
        vendorId: vendor.id,
        date,
        orderId,
        statedTotal: 8000n,
      });
      const checksum = "e".repeat(64);
      const mail = await syntheticRetainedMail(ctx.db, {
        ledgerPartyId: party.id,
        vendorId: vendor.id,
        mailboxId: "synthetic",
        messageId: "tickets",
        threadId: "tickets",
        sender: "orders@example.test",
        subject: "Two tickets",
        receivedAt: new Date("2026-10-01T12:00:00Z"),
        rawChecksum: checksum,
        content: { bodyText: "Two tickets", bodyHtml: null, snippet: null },
      });
      const [event] = await getDb(ctx.db)
        .insert(orderMailEvent)
        .values({
          orderMailId: mail.id,
          event: "placed",
          orderId,
          sourceKey: "ticket-event",
        })
        .returning();
      await publishEmailLinkDecision(
        ctx.db,
        {
          eventId: event!.id,
          purchaseId: order.id,
          decision: "linked",
          evidenceChecksum: checksum,
          decidedByUserId: ctx.actor.userId,
          proposedBy: "agent",
        },
        "automatic",
      );
      await getDb(ctx.db)
        .insert(externalSource)
        .values({ slug: "monarch", label: "Monarch" })
        .onConflictDoNothing();
      const batch = await insert(ctx.db, "transactionImport", {
        source: "monarch",
        label: "Synthetic statement",
        fingerprint: "ticket-batch",
      });
      const charges = [];
      for (const name of ["First seat", "Second seat"]) {
        const bank = await insert(ctx.db, "purchase", {
          vendorId: vendor.id,
          date: "2026-10-04",
          purchaserOverrideId: party.id,
          defaultTrade: "other",
        });
        const charge = await insert(ctx.db, "financialTransaction", {
          accountId: account.entityId,
          amount: 4000n,
          kind: "purchase",
          status: "posted",
          postedDate: "2026-10-04",
          merchant: "Synthetic airline",
          proofTier: "proven",
        });
        charges.push(charge.shortcode);
        const id = parseEntityId(
          "sourceTransactionRecord",
          crypto.randomUUID(),
        );
        await insert(ctx.db, "sourceTransactionRecord", {
          id,
          eventId: id,
          source: "monarch",
          batchId: batch.id,
          identityScope: "monarch:seats",
          identityKind: "provider",
          providerIdentity: name,
          accountId: account.entityId,
          accountDescriptor: "Synthetic wallet",
          statementDate: "2026-10-04",
          amount: 4000n,
          providerAmount: 4000n,
          rawDescription: "Synthetic airline",
          providerStatus: "posted",
          factFingerprint: name,
          acceptedTransactionId: charge.id,
        });
        await insertPurchaseEventRows(
          ctx.db,
          "FinancialTransactionAllocation",
          {
            transactionId: charge.id,
            purchaseId: bank.id,
            amountMinor: 4000n,
            confirmsMerchant: true,
          },
        );
        const line = {
          date,
          cost: 4000n,
          costType: "services",
          lineKind: "principal",
          economicRole: "vendor",
        } as const;
        await insert(ctx.db, "expense", {
          ...line,
          purchaseId: order.id,
          name,
          lineBasis: "item_line",
        });
        const lump = await insert(ctx.db, "expense", {
          ...line,
          purchaseId: bank.id,
          name: "Synthetic airline",
          lineBasis: "allocation",
          trade: "other",
          bookingTransactionCode: charge.shortcode,
        });
        if (claimed && name === "First seat")
          await getDb(ctx.db)
            .insert(ledgerSourceClaim)
            .values({
              expenseId: lump.id,
              source: "monarch",
              sourceKey: "claimed-seat",
              sourceKeyVersion: 1,
              normalizedEvidence: {
                amount: 40,
                occurredOn: null,
                description: null,
                context: null,
                disambiguator: null,
              },
              targetAmountMinor: 4000n,
              reconciliationDecision: "amounts_match",
            });
      }
      const candidates = await splitOrderPayments(ctx.db);
      expect(candidates).toHaveLength(claimed ? 0 : 1);
      if (claimed) return;
      // Simulate groups that fail locked revalidation ahead of this real fold.
      const read = splitOrderPayments;
      const [valid] = candidates;
      // A member's points on a charge keep it out, so no sweep retries it.
      const spend = (points: {
        pointsAccountId: typeof account.entityId | null;
        pointsUsed: number | null;
      }) =>
        getDb(ctx.db)
          .update(purchase)
          .set(points)
          .where(eq(purchase.id, valid!.donors[0]!.id));
      await spend({ pointsAccountId: account.entityId, pointsUsed: 5_000 });
      expect(await read(ctx.db)).toEqual([]);
      await spend({ pointsAccountId: null, pointsUsed: null });
      const refused = Array.from({ length: failures }, (_, i) => ({
        ...valid!,
        id: parseEntityId(
          "purchase",
          `00000000-0000-4000-8000-00000000000${i}`,
        ),
      }));
      const spy = vi
        .spyOn(splitRepo, "splitOrderPayments")
        .mockImplementation(async (db, id) => {
          if (!id) return [...refused, ...(await read(db))];
          if (refused.some((row) => row.id === id))
            throw createAppError("CONSTRAINT_VIOLATION", "Synthetic conflict");
          return read(db, id);
        });
      try {
        const first = await convergeFinanceDuplicatesPage(ctx.db);
        expect(first.skipped).toBe(Math.min(8, failures));
        expect(first.merged).toBe(failures > 8 ? 0 : 1);
        // "4:" hands the order cards that follow the folds to their own page.
        expect(first.next === "4:").toBe(failures <= 8);
        const last =
          failures > 8
            ? await convergeFinanceDuplicatesPage(ctx.db, { after: first.next })
            : first;
        expect(last).toMatchObject({
          merged: 1,
          skipped: failures > 8 ? failures - 8 : failures,
          next: "4:",
        });
        expect(spy.mock.calls.filter(([, id]) => id)).toHaveLength(
          failures + 1,
        );
      } finally {
        spy.mockRestore();
      }
      expect(await splitOrderPayments(ctx.db)).toEqual([]);
      const result = (await readPurchaseBookings(ctx.db, [order.id])).get(
        order.id,
      )!;
      expect(result.lines.map((l) => l.name).sort()).toEqual([
        "First seat",
        "Second seat",
      ]);
      expect(result.allocations.map((a) => a.transactionId).sort()).toEqual(
        charges.sort(),
      );
    },
  );

  it("propagates an unexpected error during locked split revalidation", async () => {
    const id = parseEntityId(
      "purchase",
      "00000000-0000-4000-8000-000000000000",
    );
    const error = new Error("Synthetic unexpected failure");
    const spy = vi
      .spyOn(splitRepo, "splitOrderPayments")
      .mockResolvedValueOnce([
        { id, shortcode: purchaseShortcode.parse("PUR-2345"), donors: [] },
      ])
      .mockRejectedValueOnce(error);
    try {
      await expect(convergeFinanceDuplicatesPage(ctx.db)).rejects.toBe(error);
      expect(spy).toHaveBeenNthCalledWith(2, expect.anything(), id);
    } finally {
      spy.mockRestore();
    }
  });
});
