import type {
  BrowserCommandObservation,
  BrowserRepairProposalPayload,
  PurchaseRepairRunInput,
} from "@cubby/schemas/browser-repair";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, eq } from "drizzle-orm";
import { uniq } from "es-toolkit";

import {
  normalizeOrderKey,
  vendorOrderIdsSql,
} from "~/domains/purchase-money/server/repo/order-identity";
import {
  carrierFamilyName,
  carrierFromNumberInContext,
  trackingIdentityNumber,
} from "~/domains/shipment/server/repo/carrier-recognition";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, shipment } from "~/server/db/schema";

import { observedParcelOrders } from "../policy/order-finding";
import type { CaptureMember } from "./grants";
import {
  memberOwnsPurchase,
  purchaseWindow,
  purchaseOrderKey,
} from "./purchase-scope";

export function observedTrackingLabels(
  pages: readonly BrowserCommandObservation[],
  window: { from?: string; to?: string } | undefined,
  allowed: (url: string) => boolean,
) {
  const labels = new Map<
    string,
    { key: string; url: string; quote: string; number: string }
  >();
  for (const { key: printed, text, url } of observedParcelOrders(
    pages,
    window,
  )) {
    const key = normalizeOrderKey(printed);
    if (!key || !allowed(url) || key.length > 64 || url.length > 2048) continue;
    for (const [quote, name, raw] of text.matchAll(
      /(?<![\p{L}\p{N}\p{M}_-])([a-z]{2,20})(?:[ \t]+tracking)?[ \t]*[#:][ \t]*([a-z0-9]{8,38})(?![\p{L}\p{N}\p{M}_-])/giu,
    )) {
      if (!name || !raw || quote.length > 500) continue;
      const carrier = carrierFamilyName(name);
      if (
        !carrier ||
        carrierFromNumberInContext(raw.toUpperCase(), name) !== carrier
      )
        continue;
      const number = trackingIdentityNumber(raw.toUpperCase());
      labels.set(key + "|" + number, { key, url, quote, number });
    }
  }
  return labels;
}

// Review only. Repeated fulfillment labels do not establish parcel contents,
// carrier possession or delivery. Never create a shipment from a page label.
export async function addTrackingFindings(
  db: Database,
  member: CaptureMember,
  target: PurchaseRepairRunInput,
  proposal: BrowserRepairProposalPayload,
  pages: readonly BrowserCommandObservation[],
  allowed: (url: string) => boolean,
) {
  if (target.targetKind !== "vendor_account" || proposal.findings.length >= 25)
    return proposal;
  if (
    !pages.some(
      (page) =>
        page.kind === "order" && /[#:][ \t]*[a-z0-9]{8}/iu.test(page.text),
    )
  )
    return proposal;
  const labels = observedTrackingLabels(pages, target.reconciliation, allowed);
  if (!labels.size) return proposal;

  const rows = await repositoryQueries(db)
    .select({ key: purchaseOrderKey, shipmentId: shipment.id })
    .from(purchase)
    .leftJoin(
      shipment,
      and(eq(shipment.purchaseId, purchase.id), notDeleted(shipment)),
    )
    .where(
      and(
        eq(purchase.vendorId, parseEntityId("vendor", target.vendorId)),
        eq(
          purchase.vendorAccountId,
          parseEntityId("vendorAccount", target.vendorAccountId),
        ),
        memberOwnsPurchase(member),
        purchaseWindow(target.reconciliation),
        eq(purchase.lifecycleDisposition, "active"),
        notDeleted(purchase),
        vendorOrderIdsSql(
          purchase.orderId,
          uniq([...labels.values()].map((l) => l.key)),
        ),
      ),
    );
  const seen = new Set<string>();
  const eligible = new Set<string>();
  for (const row of rows) {
    if (row.shipmentId || seen.has(row.key)) eligible.delete(row.key);
    else eligible.add(row.key);
    seen.add(row.key);
  }
  const findings = [...proposal.findings];
  let index = 0;
  for (const { key, url, quote, number } of labels.values()) {
    if (findings.length >= 25) break;
    if (!eligible.has(key)) continue;
    // A mention is not a citation. Bind the observed label to Pi's note
    // without replacing an existing quote or weakening a warning.
    const indexOfNote = findings.findIndex(
      (f) =>
        f.sourceUrl === url &&
        [f.detail, f.evidenceQuote, f.title].some((s) =>
          s
            ?.toUpperCase()
            .split(/[^\p{L}\p{N}\p{M}_-]+/u)
            .includes(number),
        ),
    );
    const note = findings[indexOfNote];
    if (note) {
      findings[indexOfNote] = {
        ...note,
        severity: note.severity === "info" ? "gap" : note.severity,
        evidenceQuote: note.evidenceQuote || quote,
      };
      continue;
    }
    let id: string;
    do {
      id = "tracking-" + ++index;
    } while (findings.some((f) => f.id === id));
    findings.push({
      id,
      severity: "gap",
      title: "Review tracking for order #" + key,
      detail:
        "The order page lists " +
        quote +
        ". No shipment was linked to this purchase at review time. Check for an existing parcel before adding one.",
      sourceUrl: url,
      evidenceQuote: quote,
    });
  }
  return { ...proposal, findings };
}
