import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  financialTransactionAllocation,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import { seedBankTransaction } from "~/server/domains/financial-transaction/repo/bank.fixtures";
import { createPurchaseEventRecord } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";

import { startImportRunFixture } from "../service/import-run.fixtures";
import { commitPurchaseImport, preparePurchaseImport } from "./import-orders";
import { memberImportWorld } from "./order-import.fixtures";

describe("explicit household receipt target", () => {
  const ctx = withTestDb();

  it.each(["purchaser override", "vendor account"] as const)(
    "keeps the target's %s and settles its owner's card on commit and replay",
    async (ownership) => {
      const { party: uploader, vendor } = await memberImportWorld(
        ctx.db,
        ctx.actor,
      );
      const owner = await insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic receipt purchaser",
        kind: "member",
      });
      const uploaderAccount = await insertWithShortcode(
        ctx.db,
        "vendorAccount",
        {
          ledgerPartyId: uploader.id,
          vendorId: vendor.id,
        },
      );
      const ownerAccount = await insertWithShortcode(ctx.db, "vendorAccount", {
        ledgerPartyId: owner.id,
        vendorId: vendor.id,
      });
      const ownershipFields = {
        vendorAccountId:
          ownership === "vendor account" ? ownerAccount.id : null,
        purchaserOverrideId:
          ownership === "purchaser override" ? owner.id : null,
      };
      const target = await createPurchaseEventRecord(ctx.db, "purchase", {
        ...ownershipFields,
        vendorId: vendor.id,
        date: "2026-09-01",
        orderId: "SYNTHETIC-RECEIPT",
        statedTotal: 4000n,
      });
      const card = await insertWithShortcode(ctx.db, "financialAccount", {
        name: "Synthetic purchaser card",
        identity: { kind: "credit_card", network: "visa" },
        ledgerPartyId: owner.id,
      });
      const charge = await seedBankTransaction(ctx.db, {
        accountId: card.id,
        kind: "purchase",
        status: "posted",
        amount: 4000n,
        postedDate: "2026-09-02",
        merchant: vendor.name,
      });
      const run = await startImportRunFixture(ctx.db, {
        ledgerPartyId: uploader.id,
        vendorAccountId: uploaderAccount.id,
      });
      const checksum = "a".repeat(64);
      const prepared = await preparePurchaseImport(
        ctx.db,
        {
          _runExecution: { runId: run.id, operationId: "prepare:receipt" },
          orders: [
            {
              stableOrderId: "receipt",
              itemOperationId: "item:receipt",
              vendorId: vendor.shortcode,
              targetPurchaseId: target.shortcode,
              source: {
                kind: "receipt_photo",
                externalKey: "synthetic:receipt",
                checksum,
              },
              evidenceChecksum: checksum,
              extractionRevision: "synthetic@1",
              extraction: {
                status: "ready",
                candidate: {
                  orderId: "SYNTHETIC-RECEIPT",
                  orderedAt: "2026-09-01T18:00:00Z",
                  merchant: vendor.name,
                  currency: "USD",
                  printedGrandTotal: 40,
                  lines: [
                    {
                      title: "Synthetic service",
                      amount: 40,
                      lineKind: "principal",
                      costType: "services",
                    },
                  ],
                  payments: [{ amount: 40, chargedAt: "2026-09-02T12:00:00Z" }],
                  allShipmentsDelivered: true,
                },
              },
              lineIds: ["receipt:line-1"],
              primaryDocumentImageId: null,
              screenshotImageId: null,
            },
          ],
        },
        ctx.actor,
      );
      expect(prepared.orders[0]?.targetPurchaseId).toBe(target.shortcode);
      const commit = () =>
        commitPurchaseImport(
          ctx.db,
          {
            _runExecution: { runId: run.id, operationId: "commit:receipt" },
            prepareOperationId: prepared.operationId,
            defaultTrade: "other",
            resolutions: [
              {
                stableOrderId: "receipt",
                stableLineId: "receipt:line-1",
                resolution: { kind: "expense_only" },
              },
            ],
          },
          ctx.actor,
        );
      const committed = await commit();
      expect(committed.items).toMatchObject([
        { purchaseId: target.shortcode, outcome: "updated" },
      ]);
      expect(await commit()).toEqual(committed);

      const db = getDb(ctx.db);
      expect(await db.select().from(purchase)).toMatchObject([
        { id: target.id, ...ownershipFields },
      ]);
      expect(
        await db
          .select()
          .from(financialTransactionAllocation)
          .where(eq(financialTransactionAllocation.transactionId, charge.id)),
      ).toMatchObject([{ purchaseId: target.id, amountMinor: 4000n }]);
      expect(await db.select().from(sourceOrderObservation)).toMatchObject([
        {
          purchaseId: target.id,
          ledgerPartyId: uploader.id,
          sourceKind: "receipt_photo",
        },
      ]);
    },
  );
});
