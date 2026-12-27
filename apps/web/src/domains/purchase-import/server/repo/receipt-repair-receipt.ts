import { itemizationRef } from "@cubby/schemas/browser-repair";
import {
  parseEntityId,
  type PurchaseId,
  type RunId,
} from "@cubby/schemas/identifiers";
import { commitPurchaseImportOut } from "@cubby/schemas/purchase-import";
import { runPurpose } from "@cubby/schemas/run-fields";
import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { madeProducts } from "~/domains/product/server/repo/repair-products";
import { receiptUndoneSql } from "~/domains/purchase-money/server/repo/purchase-itemization";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { purchase, run, runOperation } from "~/server/db/schema";

/** What the booking recorded so that its undo can prove and restore each effect. */
export const receiptRepairUndo = z.object({
  emailId: z.uuid(),
  observationId: z.uuid(),
  checksum: z.string(),
  purchaserPartyId: z
    .uuid()
    .transform((id) => parseEntityId("ledgerParty", id))
    .optional(),
  /** Names the whole repair for its member's undo. */
  receiptRef: itemizationRef,
  /** The order joined an existing Purchase, and this is the kernel's receipt. */
  reused: z.boolean(),
  /** The lines it added. */
  itemCount: z.number().int().nonnegative(),
  before: z.object({
    shipment: z
      .object({
        id: z.uuid(),
        orderId: z.string().nullable(),
        purpose: shipmentPurpose,
      })
      .optional(),
    shopOrder: z
      .object({ id: z.uuid(), vendorId: z.uuid().nullable() })
      .optional(),
    linkedShopIds: z.array(z.uuid()),
    addedAliasIds: z.array(z.uuid()),
  }),
  madeProducts: madeProducts.optional(),
  createdAccountId: z.uuid().optional(),
  createdVendorId: z.uuid().optional(),
  graphDigest: z.string(),
});
export type ReceiptRepairUndo = z.output<typeof receiptRepairUndo>;
export const recordedReceiptRepair = commitPurchaseImportOut.extend({
  repairUndo: receiptRepairUndo,
});

/** The booked receipt repairs a member started from one Run, or the one a
 * receipt names, newest first and whether undone or not. One this version
 * cannot read has no undo here, so it is left out. */
export async function readReceiptRepairs(
  db: Database,
  by:
    | { parentRunId: RunId }
    | { receiptRef: string }
    | { purchaseId: PurchaseId },
) {
  const ref = sql`${runOperation.result}#>>'{repairUndo,receiptRef}'`;
  const rows = await getDb(db)
    .select({
      result: runOperation.result,
      actorUserId: run.actorUserId,
      ledgerPartyId: run.ledgerPartyId,
      undone: receiptUndoneSql(purchase.id, ref),
    })
    .from(runOperation)
    .innerJoin(run, eq(run.id, runOperation.runId))
    .innerJoin(
      purchase,
      sql`${purchase.shortcode} = ${runOperation.result}#>>'{items,0,purchaseId}'`,
    )
    .where(
      and(
        eq(run.purpose, runPurpose.enum.mail_import),
        sql`${run.input} ? 'receiptRepair'`,
        eq(runOperation.kind, "commit_purchase_import"),
        eq(runOperation.state, "completed"),
        "parentRunId" in by
          ? eq(run.parentRunId, by.parentRunId)
          : "purchaseId" in by
            ? eq(purchase.id, by.purchaseId)
            : sql`${ref} = ${by.receiptRef}`,
      ),
    )
    .orderBy(desc(runOperation.completedAt), desc(runOperation.id));
  return rows.flatMap(({ result, ...row }) => {
    const recorded = recordedReceiptRepair.safeParse(result).data;
    if (!recorded) return [];
    const { runId, operationId, items, repairUndo } = recorded;
    const purchaseId = items[0]?.purchaseId;
    const { receiptRef, itemCount } = repairUndo;
    return purchaseId
      ? [{ ...row, runId, operationId, purchaseId, receiptRef, itemCount }]
      : [];
  });
}
