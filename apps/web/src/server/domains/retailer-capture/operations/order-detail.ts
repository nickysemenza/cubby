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
  purchase,
  shipment,
  sourceOrderObservation as observation,
  vendorAccount,
} from "~/server/db/schema";
import { readCaptureConvergenceReceipt } from "~/server/domains/purchase-import/operations/capture-convergence";

import { readPageEvidence } from "../repo/page-evidence";
import { readRetainedGiftCardMovements } from "../repo/settle-receipt";

export async function readCapturedOrder(
  db: Database,
  partyId: LedgerPartyId,
  orderId: string,
) {
  const q = repositoryQueries(db);
  const externalKey = retailerIntakeExternalKey("amazon", orderId);
  const [[card], [row], [evidence], pageEvidence] = await Promise.all([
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
    readPageEvidence(db, partyId, externalKey),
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
    // An order number alone names no member or retailer. Reach packages only
    // through this order's own Purchase: the one the receipt settled to, else
    // the member's Purchase of this order at this retailer.
    row
      ? q
          .select({ code: shipment.shortcode })
          .from(shipment)
          .innerJoin(purchase, eq(purchase.id, shipment.purchaseId))
          .leftJoin(
            vendorAccount,
            eq(vendorAccount.id, purchase.vendorAccountId),
          )
          .where(
            and(
              isNull(shipment.deletedAt),
              isNull(purchase.deletedAt),
              row.purchaseId
                ? eq(purchase.id, row.purchaseId)
                : and(
                    eq(purchase.vendorId, row.vendorId),
                    eq(purchase.orderId, orderId),
                    eq(vendorAccount.ledgerPartyId, partyId),
                  ),
            ),
          )
          .orderBy(shipment.shortcode)
      : [],
  ]);
  const lines = candidate?.lines ?? [];
  // A product page may show the image an order page left out. Fill it only
  // for the line that links the exact same product.
  const receiptImage = (url?: string | null): url is string =>
    typeof url === "string" &&
    (url.startsWith("https://m.media-amazon.com/images/I/") ||
      url.startsWith("https://images-na.ssl-images-amazon.com/images/I/"));
  const pageImage = (productUrl: string | null | undefined) => {
    const image = pageEvidence.find(
      (item) =>
        item.kind === "product" &&
        productUrl === "https://www.amazon.com/dp/" + item.asin,
    );
    return image?.kind === "product" && receiptImage(image.imageUrl)
      ? image.imageUrl
      : null;
  };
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
              imageUrl: receiptImage(line.imageUrl)
                ? line.imageUrl
                : pageImage(line.productUrl),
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
    ...(pageEvidence.length ? { pageEvidence } : {}),
  };
}
