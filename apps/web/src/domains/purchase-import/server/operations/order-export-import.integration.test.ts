import {
  orderExportCommitOut,
  orderExportPreviewOut,
  type OrderExportInput,
  type OrderExportPreview,
} from "@cubby/schemas/order-export";
import { and, eq } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { getDb } from "~/server/db/helpers/core";
import {
  auditLog,
  expense,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  run,
  runOperation,
  sourceOrderObservation,
} from "~/server/db/schema";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { createOperationDispatch } from "~/server/operation-runtime/operation-dispatch.server";
import { createTestRequestContext } from "~/server/testing/request-context";

import { prepareMailFinancialEvent } from "../service/mail-financial-event";
import { commitOrderExport, previewOrderExport } from "./order-export-import";
import {
  memberImport,
  memberImportWorld,
  retainedMailFixture,
} from "./order-import.fixtures";

const orderId = "111-1234567-1234567";
const amazon = [
  "Order ID,Order Date,Product Name,ASIN,Quantity,Unit Price,Total Owed,Currency,Order Status,Website",
  `${orderId},2025-03-12,Synthetic item,B000000001,1,14.20,14.20,USD,Closed,Amazon.com`,
].join("\n");
const ebay = [
  "Transaction report",
  "Transaction creation date,Type,Order number,Net amount,Payout currency,Payout ID,Gross transaction amount,Transaction currency,Reference ID",
  "2025-03-12,Payout,--,-12.95,USD,P-SYNTH,--,USD,--",
  "2025-03-12,Refund,11-00001-00001,-2.95,USD,P-SYNTH,-3.25,USD,R-SYNTH",
].join("\n");

function selection(input: OrderExportInput, preview: OrderExportPreview) {
  return {
    ...input,
    fingerprint: preview.fingerprint,
    selected: preview.rows
      .filter(({ selectable }) => selectable)
      .map(({ key, targetFingerprint }) => ({ key, targetFingerprint })),
  };
}

describe("retailer file import preview and commit", () => {
  const ctx = withTestDb();

  it("retains reviewed eBay report evidence once across exact and overlapping replays", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const member = { actor: ctx.actor, partyId: party.id };
    const input = { csv: ebay, page: 0 };
    const db = getDb(ctx.db);
    const preview = await previewOrderExport(ctx.db, member, input);
    expect(await db.select().from(run)).toHaveLength(0);
    expect(
      preview.rows.map(({ status, selectable }) => [status, selectable]),
    ).toEqual([
      ["unmatched", true],
      ["adjustment", true],
    ]);

    const reviewed = selection(input, preview);
    const committed = await commitOrderExport(ctx.db, member, reviewed);
    expect(committed.items.map(({ outcome }) => outcome)).toEqual([
      "retained",
      "retained",
    ]);
    await expect(commitOrderExport(ctx.db, member, reviewed)).resolves.toEqual(
      committed,
    );
    expect(await db.select().from(run)).toMatchObject([
      { purpose: "file_import", ordersSeen: 2 },
    ]);
    const evidence = await db
      .select()
      .from(runOperation)
      .where(eq(runOperation.kind, "ebay_settlement_evidence"));
    expect(evidence.map(({ result }) => result)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reference: "P-SYNTH",
          amounts: [{ label: "Net", minor: -1295, currency: "USD" }],
        }),
        expect.objectContaining({ reference: "R-SYNTH" }),
      ]),
    );
    expect(evidence).toHaveLength(2);
    const overlap = {
      csv: ebay
        .split("\n")
        .filter((line) => !line.includes("Payout,--"))
        .join("\n"),
      page: 0,
    };
    await expect(
      previewOrderExport(ctx.db, member, overlap),
    ).resolves.toMatchObject({
      rows: [{ reference: "R-SYNTH", status: "duplicate", selectable: false }],
    });
    await expect(
      previewOrderExport(ctx.db, member, {
        ...input,
        csv: ebay.replace("-2.95", "-2.96"),
      }),
    ).resolves.toMatchObject({
      rows: [
        { status: "duplicate" },
        { status: "conflict", selectable: false },
      ],
    });
    expect(await db.select().from(financialTransaction)).toHaveLength(0);
    expect(await db.select().from(financialTransactionAllocation)).toHaveLength(
      0,
    );
  });

  it("refuses a stale Amazon preview and reuses the existing same-total order", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor, {
      vendor: { name: "Amazon" },
    });
    const member = { actor: ctx.actor, partyId: party.id };
    const input = { csv: amazon, page: 0 };
    const [initial] = (
      await memberImport(ctx.db, ctx.actor, {
        key: "synthetic-amazon-existing",
        orders: [
          {
            stableOrderId: "prior",
            vendorId: vendor.shortcode,
            source: {
              kind: "vendor_export",
              externalKey: "synthetic-prior",
              checksum: "a".repeat(64),
            },
            extraction: {
              status: "ready",
              candidate: {
                orderId,
                orderedAt: "2025-03-12",
                merchant: "Amazon",
                currency: "USD",
                printedGrandTotal: 14.2,
                lines: [
                  {
                    title: "Synthetic item",
                    amount: 14.2,
                    quantity: 1,
                    lineKind: "principal",
                  },
                ],
                payments: [],
              },
            },
          },
        ],
      })
    ).committed.items;
    expect(initial?.outcome).toBe("created");
    const { output: account } = await createRepoEntity(
      ctx,
      "financialAccount",
      {
        name: "Synthetic account",
        identity: { kind: "cash" },
        ledgerPartyId: party.shortcode,
      },
    );
    const { output: otherPurchase } = await createRepoEntity(ctx, "purchase", {
      date: "2025-03-12",
      vendorId: vendor.shortcode,
      statedTotal: 5.8,
      orderId: "synthetic-other",
    });
    await createRepoEntity(ctx, "financialTransaction", {
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2025-03-13",
      merchant: "Amazon",
      amount: 20,
      sourceRefs: [
        {
          source: "synthetic-statement",
          externalId: "synthetic-posted-charge",
        },
      ],
      allocations: [
        { purchaseId: initial!.purchaseId!, amount: 14.2 },
        { purchaseId: otherPurchase.id, amount: 5.8 },
      ],
    });
    const db = getDb(ctx.db);
    const allocations = await db.select().from(financialTransactionAllocation);
    const transactions = await db.select().from(financialTransaction);
    expect(allocations).toHaveLength(2);
    expect(transactions).toHaveLength(1);
    // A member committed this one by hand, so no Run claims it.
    const [booked] = await db
      .select({ id: purchase.id })
      .from(purchase)
      .where(eq(purchase.shortcode, initial!.purchaseId!));
    expect(
      await db
        .select({ runId: auditLog.runId })
        .from(auditLog)
        .where(
          and(eq(auditLog.entityId, booked!.id), eq(auditLog.action, "create")),
        ),
    ).toEqual([{ runId: null }]);
    const context = requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const { handleOperationRequest } = createOperationDispatch({
      authenticate: async () =>
        systemPrincipal(context, { channel: "browser", credential: "cookie" }),
    });
    async function browserOperation(operation: string, args: unknown) {
      const response = await handleOperationRequest(
        new Request(`https://cubby.example/api/operations/${operation}`, {
          method: "POST",
          body: JSON.stringify({ operation, input: args }),
        }),
      );
      const envelope = await response.json();
      expect(envelope).toMatchObject({ ok: true });
      return envelope.data;
    }
    const preview = orderExportPreviewOut.parse(
      await browserOperation("imports.previewOrderExport", input),
    );
    expect(preview.rows).toMatchObject([
      { status: "matched", purchaseId: initial?.purchaseId },
    ]);
    const before = await db
      .select({ id: expense.id, cost: expense.cost })
      .from(expense);
    const attempt = selection(input, preview);
    await expect(
      commitOrderExport(ctx.db, member, {
        ...attempt,
        fingerprint: "0".repeat(64),
      }),
    ).rejects.toThrow(/preview changed/iu);
    const result = orderExportCommitOut.parse(
      await browserOperation("imports.commitOrderExport", attempt),
    );
    expect(result.items).toMatchObject([{ purchaseId: initial?.purchaseId }]);
    // Only the file Cubby read itself is an order export: the same kind of
    // source that an agent hands over proves no route.
    expect(
      await db
        .select({
          kind: sourceOrderObservation.sourceKind,
          route: sourceOrderObservation.route,
        })
        .from(sourceOrderObservation)
        .orderBy(sourceOrderObservation.createdAt),
    ).toEqual([
      { kind: "vendor_export", route: null },
      { kind: "vendor_export", route: "order_export" },
    ]);
    const receipt = await browserOperation("work.captureConvergence", {
      runId: result.runId,
      includeItems: true,
    });
    expect(receipt).toMatchObject({
      converged: false,
      totals: { settled: 1, unresolved: 1 },
      items: [
        {
          purchaseId: initial?.purchaseId,
          itemized: true,
          paymentSettled: true,
          itemLines: 1,
          linkedProductLines: 0,
          identifiedLines: 0,
        },
      ],
    });
    expect(
      await browserOperation("work.captureConvergence", {
        externalKeys: ["missing-synthetic"],
      }),
    ).toMatchObject({
      converged: false,
      unresolvedExternalKeys: ["missing-synthetic"],
    });
    await expect(commitOrderExport(ctx.db, member, attempt)).resolves.toEqual(
      result,
    );
    expect(await db.select().from(purchase)).toHaveLength(2);
    expect(
      await db.select({ id: expense.id, cost: expense.cost }).from(expense),
    ).toEqual(before);
    expect(await db.select().from(financialTransactionAllocation)).toEqual(
      allocations,
    );
    expect(await db.select().from(financialTransaction)).toEqual(transactions);

    const { output: card } = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic shipment card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: party.shortcode,
      cardNumbers: [
        {
          last4: "1234",
          kind: "primary",
          note: null,
          validFrom: null,
          validTo: null,
        },
      ],
    });
    const shipmentInput = {
      ...input,
      csv: amazon
        .split("\n")
        .map((line, index) =>
          index === 0
            ? `${line},Carrier Name & Tracking Number,Ship Date,Shipment Status,Payment Method Type`
            : `${line},UPS(TEST0001),2025-03-13T12:00:00Z,Shipped,Visa - 1234`,
        )
        .join("\n"),
    };
    const bookCharge = async (key: string, status: "observed" | "posted") => {
      const { output: donor } = await createRepoEntity(ctx, "purchase", {
        date: "2025-03-13",
        vendorId: vendor.shortcode,
      });
      const { output: charge } = await createRepoEntity(
        ctx,
        "financialTransaction",
        {
          accountId: card.id,
          kind: "purchase",
          status,
          postedDate: "2025-03-13",
          merchant: "Amazon",
          amount: 14.2,
          sourceRefs: [{ source: "synthetic-statement", externalId: key }],
          allocations: [{ purchaseId: donor.id, amount: 14.2 }],
        },
      );
      return charge.id;
    };
    const chargeId = await bookCharge("synthetic-shipment-1", "posted");
    const shipmentPreview = await previewOrderExport(
      ctx.db,
      member,
      shipmentInput,
    );
    expect(shipmentPreview.rows[0]?.possibleShipmentCharges).toEqual([
      chargeId,
    ]);
    await bookCharge("synthetic-shipment-2", "observed");
    const ambiguous = await previewOrderExport(ctx.db, member, shipmentInput);
    expect(ambiguous.rows[0]?.possibleShipmentCharges).toBeUndefined();
  });

  it("uses the retained original to prepare a deterministic payout and holds a split notice", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const original = {
      ledgerPartyId: party.id,
      sender: "payments@ebay.com",
      subject: "Your eBay payout was sent",
      checksum: "a".repeat(64),
      bodyText: "Payout ID: P-SYNTH\nPayout amount: USD 20.45",
    };
    const sent = await retainedMailFixture(ctx.db, {
      ...original,
      messageId: "synthetic-payout",
    });
    const split = await retainedMailFixture(ctx.db, {
      ...original,
      messageId: "synthetic-payout-split",
      checksum: "b".repeat(64),
      bodyText: `${original.bodyText}\nPayout fee: USD 2.00`,
    });
    const ports = {
      decide: async () => ({
        answers: {
          selection: {
            type: "choice" as const,
            choice: "c0",
            confidence: 0.98,
            probabilities: { c0: 0.98, c1: 0.01, c2: 0.01 },
          },
        },
      }),
      extract: async (): Promise<never> => {
        throw new Error(
          "Recognized settlement notices should skip model extraction.",
        );
      },
    };
    await expect(
      prepareMailFinancialEvent(
        ctx.db,
        { emailId: sent.emailId, dryRun: true },
        ctx.actor,
        ports,
      ),
    ).resolves.toMatchObject({
      status: "verified",
      preparation: {
        event: {
          kind: "incoming_payment",
          providerEventId: "P-SYNTH",
          amount: { currency: "USD", minor: 2045 },
        },
      },
    });
    await expect(
      prepareMailFinancialEvent(
        ctx.db,
        { emailId: split.emailId, dryRun: true },
        ctx.actor,
        ports,
      ),
    ).resolves.toMatchObject({
      status: "unverified",
      reason: expect.stringMatching(/fees/u),
    });
  });
});
