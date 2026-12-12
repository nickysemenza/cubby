import type { ProductId, PurchaseId } from "@cubby/schemas/identifiers";
import type { ImportExtractionOutcome } from "@cubby/schemas/purchase-import";
import type {
  HistorySummary,
  PageEvidence,
} from "@cubby/schemas/retailer-intake";
import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";

import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  retailerCaptureGrant as grant,
  retailerPageEvidence as evidence,
  retailerTenderEvidence as tender,
} from "~/server/db/retailer-capture-schema";
import { product, shipment } from "~/server/db/schema";
import { getProductCoverImageUrlsByProductIds } from "~/server/domains/product/repo/crud";
import { readOrderLineCoverBindings } from "~/server/domains/product/repo/order-line-cover";
import { loadPurchaseEffectiveDeliveryStatuses } from "~/server/domains/shipment/repo/delivery-state";

import type { CaptureBinding } from "./grants";
import {
  cents,
  judge,
  lineAsin,
  orderFacts,
  rivalDebit,
  slot,
} from "./page-evidence";

/**
 * What another retailer page could still add to one order Cubby holds a ready
 * receipt for. `products` are ASINs whose product page is wanted; `shipment`,
 * `return` and `gift_card` say that page is wanted when the client has a link
 * to it. `review` marks a kept-aside read or tender that no further page read
 * settles: it needs the member, not the client.
 */
export type HistoryGap = {
  orderId: string;
  products: string[];
  shipment: boolean;
  return: boolean;
  gift_card: boolean;
  review: boolean;
};

type TenderRefund = {
  reference: string;
  amount: number;
  creditedAt: string;
  hold: string | null;
};

/** Everything already filed for one ready order of this member and account. */
export type GapInputs = {
  /** The list card as submitted in this request. */
  order: HistorySummary;
  /** The latest captured receipt; only a ready one reaches here. */
  receipt: ImportExtractionOutcome;
  refunds: TenderRefund[];
  giftHold: string | null;
  accepted: PageEvidence[];
  held: PageEvidence[];
  /** ASINs whose exact linked Product already has a cover, brand and model. */
  described: ReadonlySet<string>;
  /** All linked Purchases show delivery. */
  delivered: boolean;
  /** A return shipment alone does not establish a refund. */
  returnRecorded: boolean;
  returnPackage?: boolean;
};

function describedPages(items: PageEvidence[]) {
  return new Set(
    items.flatMap((item) =>
      item.kind === "product" && item.brand && item.imageUrl && item.model
        ? [item.asin]
        : [],
    ),
  );
}

export function assessGap(input: GapInputs): HistoryGap {
  const { order, accepted } = input;
  const facts = orderFacts(order, input.receipt, input.refunds);
  const of = <K extends PageEvidence["kind"]>(kind: K) =>
    accepted.filter(
      (item): item is Extract<PageEvidence, { kind: K }> => item.kind === kind,
    );
  const read = describedPages(accepted);
  const products = [...facts.asins]
    .filter((asin) => !read.has(asin) && !input.described.has(asin))
    .sort();

  // Delivery and a refund are final. Any earlier accepted status is stale:
  // the page may have moved on since it was read.
  const shipments = of("shipment");
  let shipment =
    !input.delivered &&
    (!shipments.length ||
      shipments.some((item) => item.status !== "delivered"));
  const returns = of("return");
  let back =
    !input.returnRecorded &&
    (returns.length
      ? returns.some((item) => item.status !== "refunded")
      : !!order.returnStatus || !!input.returnPackage);
  // Balance activity can only verify tender the receipt itself prints.
  const gifts = of("gift_card");
  let giftCard =
    (!!facts.giftCardCents &&
      !gifts.some(
        (item) =>
          item.amount < 0 && -cents(item.amount) === facts.giftCardCents,
      )) ||
    facts.refunds.some(
      (refund) =>
        !gifts.some(
          (item) =>
            item.reference === refund.reference &&
            cents(item.amount) === cents(refund.amount) &&
            item.occurredAt === refund.creditedAt,
        ),
    );

  let review = !!input.giftHold || input.refunds.some((refund) => refund.hold);
  // Judge each kept-aside read against today's facts: one the order now
  // proves is wanted again, one that still fails needs the member.
  for (const item of input.held) {
    const verdict = judge(
      item,
      accepted.find((saved) => slot(saved) === slot(item)),
      facts,
      rivalDebit(item, accepted),
    );
    if (verdict === "replay") continue;
    if ("hold" in verdict) review = true;
    else if (item.kind === "shipment") shipment = true;
    else if (item.kind === "return") back = true;
    else if (item.kind === "gift_card") giftCard = true;
  }
  return {
    orderId: order.orderId,
    products,
    shipment,
    return: back,
    gift_card: giftCard,
    review,
  };
}

/** One nonheld order with a ready receipt, as `recordHistory` resolved it. */
export type ReadyOrder = {
  order: HistorySummary;
  externalKey: string;
  receipt: ImportExtractionOutcome;
  /** This member's observations of the order, from every source. */
  observationIds: string[];
  /** The order's live Purchases at the destination Vendor and account. */
  purchases: { id: PurchaseId; disposition: string }[];
};

/**
 * Assess every ready order in a fixed number of reads, whatever the page
 * size. Runs under `recordHistory`'s order locks and writes nothing. An order
 * with page or tender evidence filed under anyone else gets no entry.
 */
export async function readHistoryGaps(
  db: Database,
  source: CaptureBinding,
  ready: ReadyOrder[],
): Promise<HistoryGap[]> {
  if (!ready.length) return [];
  const q = repositoryQueries(db);
  const externalKeys = ready.map((row) => row.externalKey);
  const owner = {
    account: grant.vendorAccountId,
    party: grant.ledgerPartyId,
  };
  const pages = await q
    .select({
      externalKey: evidence.externalKey,
      evidence: evidence.evidence,
      hold: evidence.hold,
      ...owner,
    })
    .from(evidence)
    .innerJoin(grant, eq(grant.id, evidence.grantId))
    .where(inArray(evidence.externalKey, externalKeys))
    .orderBy(asc(evidence.observedAt), asc(evidence.id));
  const tenders = await q
    .select({
      externalKey: tender.externalKey,
      refunds: tender.refunds,
      giftHold: tender.giftHold,
      ...owner,
    })
    .from(tender)
    .innerJoin(grant, eq(grant.id, tender.grantId))
    .where(inArray(tender.externalKey, externalKeys));
  const foreign = (row: { party: string; account: string }) =>
    row.party !== source.ledgerPartyId ||
    row.account !== source.vendorAccountId;
  const orders = ready.flatMap((row) => {
    const mine = pages.filter((page) => page.externalKey === row.externalKey);
    const paid = tenders.find((t) => t.externalKey === row.externalKey);
    if (mine.some(foreign) || (paid && foreign(paid))) return [];
    const accepted = mine.flatMap((p) => (p.hold === null ? [p.evidence] : []));
    const read = describedPages(accepted);
    return [
      {
        ...row,
        accepted,
        held: mine.flatMap((p) => (p.hold === null ? [] : [p.evidence])),
        refunds: paid?.refunds ?? [],
        giftHold: paid?.giftHold ?? null,
        unread: [...orderFacts(row.order, row.receipt, []).asins].filter(
          (asin) => !read.has(asin),
        ),
      },
    ];
  });

  // A line names its Product through its accepted Expense. Mail and Shop
  // observations of the same order count beside the captured receipt.
  const bindings = await readOrderLineCoverBindings(db, {
    observationIds: orders.flatMap((row) =>
      row.unread.length ? row.observationIds : [],
    ),
  });
  const productIds = [...new Set(bindings.map((b) => b.productId))];
  const described = new Set<ProductId>();
  if (productIds.length) {
    const rows = await q
      .select({ id: product.id, brand: product.brandId, model: product.model })
      .from(product)
      .where(and(inArray(product.id, productIds), isNull(product.deletedAt)));
    const covers = await getProductCoverImageUrlsByProductIds(db, productIds);
    for (const row of rows)
      if (row.brand && row.model?.trim() && covers.has(row.id))
        described.add(row.id);
  }

  const purchaseIds = [
    ...new Set(orders.flatMap((row) => row.purchases.map((p) => p.id))),
  ];
  const delivery = await loadPurchaseEffectiveDeliveryStatuses(db, purchaseIds);
  const returned = purchaseIds.length
    ? await q
        .select({ purchaseId: shipment.purchaseId })
        .from(shipment)
        .where(
          and(
            inArray(shipment.purchaseId, purchaseIds),
            eq(shipment.purpose, shipmentPurpose.enum.return),
            isNull(shipment.deletedAt),
          ),
        )
    : [];

  return orders.map((row) => {
    return assessGap({
      order: row.order,
      receipt: row.receipt,
      refunds: row.refunds,
      giftHold: row.giftHold,
      accepted: row.accepted,
      held: row.held,
      described: new Set(
        bindings.flatMap((b) => {
          const asin = lineAsin(b.productUrl);
          return asin &&
            row.observationIds.includes(b.observationId) &&
            described.has(b.productId)
            ? [asin]
            : [];
        }),
      ),
      delivered:
        row.purchases.length > 0 &&
        row.purchases.every((p) => delivery.get(p.id) === "delivered"),
      returnRecorded:
        row.purchases.length > 0 &&
        row.purchases.every((p) => p.disposition !== "active"),
      returnPackage: row.purchases.some((p) =>
        returned.some((r) => r.purchaseId === p.id),
      ),
    });
  });
}
