import {
  parseShortcodeFor,
  type LedgerPartyId,
} from "@cubby/schemas/identifiers";
import { retailerIntakeExternalKey } from "@cubby/schemas/retailer-intake";
import { and, desc, eq, isNotNull, isNull } from "drizzle-orm";

import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  retailerCaptureGrant as grant,
  retailerOrderSummary as summary,
  retailerTenderEvidence as tender,
} from "~/server/db/retailer-capture-schema";
import {
  shipment,
  sourceOrderObservation as observation,
} from "~/server/db/schema";
import { readCaptureConvergenceReceipt } from "~/server/domains/purchase-import/operations/capture-convergence";

import { readRetainedGiftCardMovements } from "../repo/settle-receipt";

export async function readCapturedOrder(
  db: Database,
  partyId: LedgerPartyId,
  orderId: string,
) {
  const q = repositoryQueries(db);
  const externalKey = retailerIntakeExternalKey("amazon", orderId);
  const [[card], [row], [evidence]] = await Promise.all([
    q
      .select({ summary: summary.summary })
      .from(summary)
      .innerJoin(grant, eq(grant.id, summary.grantId))
      .where(
        and(
          eq(summary.externalKey, externalKey),
          eq(grant.ledgerPartyId, partyId),
        ),
      ),
    q
      .select({
        orderKey: observation.orderKey,
        vendorId: observation.vendorId,
        purchaseId: observation.purchaseId,
        bindings: observation.productBindings,
        extraction: observation.extraction,
        at: observation.createdAt,
      })
      .from(observation)
      .where(
        and(
          eq(observation.sourceExternalKey, externalKey),
          eq(observation.ledgerPartyId, partyId),
        ),
      )
      .orderBy(desc(observation.createdAt), desc(observation.id))
      .limit(1),
    q
      .select({ refunds: tender.refunds, giftHold: tender.giftHold })
      .from(tender)
      .innerJoin(grant, eq(grant.id, tender.grantId))
      .where(
        and(
          eq(tender.externalKey, externalKey),
          eq(grant.ledgerPartyId, partyId),
        ),
      ),
  ]);
  if (!card && !row) return null;
  const candidate = row?.extraction.candidate;
  const [movements, result, emails, packages] = await Promise.all([
    row?.vendorId && evidence
      ? readRetainedGiftCardMovements(db, {
          vendorId: row.vendorId,
          ledgerPartyId: partyId,
          orderId,
        })
      : [],
    readCaptureConvergenceReceipt(
      db,
      { externalKeys: [externalKey], includeItems: true },
      partyId,
    ),
    row
      ? q
          .selectDistinct({ id: observation.emailId })
          .from(observation)
          .where(
            and(
              eq(observation.orderKey, row.orderKey),
              eq(observation.ledgerPartyId, partyId),
              isNotNull(observation.emailId),
            ),
          )
      : [],
    row
      ? q
          .select({ code: shipment.shortcode })
          .from(shipment)
          .where(and(eq(shipment.orderId, orderId), isNull(shipment.deletedAt)))
      : [],
  ]);
  const lines = candidate?.lines ?? [];
  return {
    summary: card?.summary ?? null,
    receipt:
      row && candidate
        ? {
            merchant: candidate.merchant ?? "Amazon",
            orderedAt: candidate.orderedAt,
            total: candidate.printedGrandTotal,
            giftCardApplied:
              candidate.payments.reduce(
                (sum, p) =>
                  sum +
                  (p.tender === "stored_value"
                    ? Math.round(p.amount * 100)
                    : 0),
                0,
              ) / 100,
            legacyGift: lines.some(
              (line) =>
                /gift[ -]?card (amount|applied)/iu.test(line.title) &&
                (line.amount ?? 0) < 0,
            ),
            receivedAt: row.at.toISOString(),
            lines: lines.map((line, index) => ({
              lineId:
                row.bindings.find((b) => b.lineIndex === index)?.stableLineId ??
                String(index),
              title: line.title,
              amount: line.amount,
              quantity: line.quantity ?? null,
              kind: line.lineKind,
              productUrl: line.productUrl?.startsWith(
                "https://www.amazon.com/dp/",
              )
                ? line.productUrl
                : null,
              imageUrl: line.imageUrl?.startsWith(
                "https://m.media-amazon.com/images/I/",
              )
                ? line.imageUrl
                : null,
            })),
            giftHold: evidence?.giftHold ?? null,
            refunds: (evidence?.refunds ?? []).map(
              ({ reference, amount, creditedAt, hold }) => ({
                reference,
                amount,
                creditedAt,
                posted:
                  !hold &&
                  movements.some(
                    (m) =>
                      m.kind === "refund" &&
                      m.reference === reference &&
                      m.amount === -amount &&
                      row.purchaseId !== null &&
                      m.purchaseIds.includes(row.purchaseId),
                  ),
              }),
            ),
          }
        : null,
    outcome: result.items?.[0] ?? null,
    shipments: packages.map((p) => parseShortcodeFor("shipment", p.code)),
    emails: emails.length,
  };
}
