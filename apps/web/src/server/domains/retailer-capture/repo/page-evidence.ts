import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import type { ImportExtractionOutcome } from "@cubby/schemas/purchase-import";
import {
  retailerIntakeExternalKey,
  type PageEvidence,
} from "@cubby/schemas/retailer-intake";
import { and, asc, desc, eq, inArray, or, isNull } from "drizzle-orm";
import { isEqual } from "es-toolkit";

import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  retailerCaptureGrant as grant,
  retailerOrderSummary as summary,
  retailerPageEvidence as evidence,
  retailerTenderEvidence as tender,
} from "~/server/db/retailer-capture-schema";
import {
  purchase,
  sourceOrderObservation as observation,
} from "~/server/db/schema";
import { sourceOrderKey } from "~/server/domains/purchase-money/repo/source-order-key";

import { lockCapture, receiptBinding, type CaptureBinding } from "./grants";

const GROCERY_PAGE = "https://www.amazon.com/fopo/order-details";
/** Held reads kept per order; later ones are still counted, not stored. */
const MAX_HELD_PER_ORDER = 20;

/** Why a read of a known order was kept aside instead of accepted. */
type PageEvidenceHold =
  | "asin_not_in_order"
  | "contradiction"
  | "exceeds_order"
  | "gift_card_unverified"
  | "gift_card_mismatch"
  | "gift_card_ambiguous";

const key = (orderId: string) => retailerIntakeExternalKey("amazon", orderId);
export const cents = (dollars: number) => Math.round(dollars * 100);
const identity = (item: PageEvidence) =>
  item.kind === "product"
    ? item.asin
    : item.kind === "shipment"
      ? item.tracking
      : item.reference;
export const slot = (item: PageEvidence) =>
  [key(item.orderId), item.kind, identity(item)].join("|");
// SAFETY: dropping undefined optional keys keeps the same evidence variant.
const compact = <T extends PageEvidence>(item: T) =>
  Object.fromEntries(
    Object.entries(item).filter(([, value]) => value !== undefined),
  ) as T;

/** What Cubby already holds about one order of this member and account. */
export type OrderFacts = {
  asins: Set<string>;
  orderedAt: string | null;
  /** The latest ready receipt's printed total, or null without one. */
  totalCents: number | null;
  /** Gift card tender on the latest ready receipt, or null without one. */
  giftCardCents: number | null;
  refunds: { reference: string; amount: number; creditedAt: string }[];
};

type Verdict = "replay" | { save: PageEvidence } | { hold: PageEvidenceHold };

const RETURN_STAGE = { started: 0, received: 1, refunded: 2 } as const;
const PRODUCT_FIELDS = ["title", "brand", "imageUrl", "model"] as const;

const merged = (saved: PageEvidence, next: PageEvidence): Verdict =>
  isEqual(saved, next) ? "replay" : { save: next };

/**
 * One read against the accepted evidence of the same identity. A read that
 * repeats or is covered by the saved one replays; one that adds a missing
 * optional fact or moves a status forward saves; one that disagrees holds.
 */
export function judge(
  item: PageEvidence,
  saved: PageEvidence | undefined,
  facts: OrderFacts,
  rivalDebit: boolean,
): Verdict {
  switch (item.kind) {
    case "product": {
      if (!facts.asins.has(item.asin)) return { hold: "asin_not_in_order" };
      if (saved?.kind !== "product") return { save: item };
      return PRODUCT_FIELDS.some(
        (field) =>
          item[field] !== undefined &&
          saved[field] !== undefined &&
          item[field] !== saved[field],
      )
        ? { hold: "contradiction" }
        : merged(saved, { ...saved, ...item });
    }
    case "shipment": {
      if (saved?.kind !== "shipment") return { save: item };
      if (saved.status === item.status) return "replay";
      // Delivery is final; before it a package moves both ways.
      return saved.status === "delivered"
        ? { hold: "contradiction" }
        : { save: item };
    }
    case "return": {
      if (
        item.amount !== undefined &&
        facts.totalCents !== null &&
        cents(item.amount) > facts.totalCents
      )
        return { hold: "exceeds_order" };
      if (saved?.kind !== "return") return { save: item };
      return RETURN_STAGE[item.status] < RETURN_STAGE[saved.status] ||
        (item.amount !== undefined &&
          saved.amount !== undefined &&
          item.amount !== saved.amount)
        ? { hold: "contradiction" }
        : merged(saved, { ...saved, ...item });
    }
    case "gift_card": {
      if (saved?.kind === "gift_card")
        return saved.amount === item.amount &&
          saved.occurredAt === item.occurredAt
          ? "replay"
          : { hold: "gift_card_mismatch" };
      if (facts.orderedAt && item.occurredAt < facts.orderedAt)
        return { hold: "gift_card_mismatch" };
      if (item.amount < 0) {
        // Spend is proven only by the receipt's own gift card tender, and
        // only for the one movement that carries all of it.
        if (!facts.giftCardCents) return { hold: "gift_card_unverified" };
        if (-cents(item.amount) !== facts.giftCardCents)
          return { hold: "gift_card_mismatch" };
        return rivalDebit ? { hold: "gift_card_ambiguous" } : { save: item };
      }
      // A credit is proven only by the receipt's refund of the same reference.
      const same = (refund: OrderFacts["refunds"][number]) =>
        cents(refund.amount) === cents(item.amount) &&
        refund.creditedAt === item.occurredAt;
      const exact = facts.refunds.find(
        (refund) => refund.reference === item.reference,
      );
      if (exact)
        return same(exact) ? { save: item } : { hold: "gift_card_mismatch" };
      return {
        hold: facts.refunds.some(same)
          ? "gift_card_ambiguous"
          : "gift_card_unverified",
      };
    }
  }
}

export const lineAsin = (productUrl: string | null | undefined) =>
  /^https:\/\/www\.amazon\.com\/dp\/([A-Z0-9]{10})$/u.exec(
    productUrl ?? "",
  )?.[1];

/** The checkable facts of one order: its list card and latest ready receipt. */
export function orderFacts(
  card: { products: readonly string[]; orderedAt: string | null } | undefined,
  latest: ImportExtractionOutcome | undefined,
  refunds: OrderFacts["refunds"],
): OrderFacts {
  const receipt = latest?.status === "ready" ? latest.candidate : null;
  return {
    asins: new Set([
      ...(card?.products ?? []),
      ...(receipt?.lines ?? []).flatMap(
        (line) => lineAsin(line.productUrl) ?? [],
      ),
    ]),
    orderedAt: receipt?.orderedAt?.slice(0, 10) ?? card?.orderedAt ?? null,
    totalCents:
      receipt?.printedGrandTotal == null
        ? null
        : cents(receipt.printedGrandTotal),
    giftCardCents: receipt
      ? receipt.payments.reduce(
          (sum, payment) =>
            sum +
            (payment.tender === "stored_value" ? cents(payment.amount) : 0),
          0,
        )
      : null,
    refunds,
  };
}

/** A gift card spend on the same order under another reference. */
export const rivalDebit = (item: PageEvidence, others: PageEvidence[]) =>
  item.kind === "gift_card" &&
  item.amount < 0 &&
  others.some(
    (other) =>
      other.kind === "gift_card" &&
      other.orderId === item.orderId &&
      other.reference !== item.reference &&
      other.amount < 0,
  );

/**
 * Store what retailer pages printed about orders this member already has
 * here. Runs inside the caller's transaction. It takes the same order locks
 * as detail and history intake, revalidates the grant under them, and writes
 * only `RetailerPageEvidence`: no order, Purchase, money or record edit.
 *
 * An item whose order is unknown here or filed under anyone else is counted
 * as held and not stored. An item of a known order that fails its check is
 * stored beside the accepted evidence with its hold code.
 */
export async function recordPageEvidence(
  db: Database,
  source: CaptureBinding,
  grantId: string,
  items: PageEvidence[],
) {
  const q = repositoryQueries(db);
  const ids = [...new Set(items.map((item) => item.orderId))];
  const externalKeys = ids.map(key);
  const orderKey = (binding: CaptureBinding, orderId: string) =>
    sourceOrderKey({ vendorId: binding.vendorId, orderId });
  // Store receipts file under the member's separate grocery account.
  const grocery = await receiptBinding(db, source, GROCERY_PAGE);
  const keys = ids.flatMap((id) => [
    orderKey(source, id),
    ...(grocery ? [orderKey(grocery, id)] : []),
  ]);
  const denied = await lockCapture(
    db,
    source,
    grocery ?? source,
    [...keys, ...externalKeys],
    grantId,
  );
  if (denied) return denied;
  if (
    (await receiptBinding(db, source, GROCERY_PAGE))?.vendorAccountId !==
    grocery?.vendorAccountId
  )
    return "account_conflict" as const;

  const cards = await q
    .select({
      externalKey: summary.externalKey,
      account: grant.vendorAccountId,
      party: grant.ledgerPartyId,
      summary: summary.summary,
    })
    .from(summary)
    .innerJoin(grant, eq(summary.grantId, grant.id))
    .where(inArray(summary.externalKey, externalKeys));
  const receipts = await q
    .select({
      orderKey: observation.orderKey,
      party: observation.ledgerPartyId,
      external: observation.sourceExternalKey,
      extraction: observation.extraction,
    })
    .from(observation)
    .where(
      or(
        inArray(observation.orderKey, keys),
        inArray(observation.sourceExternalKey, externalKeys),
      ),
    )
    .orderBy(desc(observation.createdAt), desc(observation.id));
  const purchases = await q
    .select({
      vendor: purchase.vendorId,
      account: purchase.vendorAccountId,
      orderId: purchase.orderId,
    })
    .from(purchase)
    .where(and(inArray(purchase.orderId, ids), isNull(purchase.deletedAt)));
  const tenders = await q
    .select({
      externalKey: tender.externalKey,
      party: grant.ledgerPartyId,
      refunds: tender.refunds,
    })
    .from(tender)
    .innerJoin(grant, eq(grant.id, tender.grantId))
    .where(inArray(tender.externalKey, externalKeys));
  const prior = await q
    .select({
      id: evidence.id,
      externalKey: evidence.externalKey,
      evidence: evidence.evidence,
      hold: evidence.hold,
      account: grant.vendorAccountId,
      party: grant.ledgerPartyId,
    })
    .from(evidence)
    .innerJoin(grant, eq(grant.id, evidence.grantId))
    .where(inArray(evidence.externalKey, externalKeys))
    .orderBy(asc(evidence.observedAt), asc(evidence.id));

  /** The order's facts, or null when it is unknown here or not this member's. */
  const factsFor = (orderId: string): OrderFacts | null => {
    const externalKey = key(orderId);
    const card = cards.find((row) => row.externalKey === externalKey);
    const captured = receipts.filter(
      (row) =>
        row.external === externalKey && row.party === source.ledgerPartyId,
    );
    if (!card && !captured.length) return null;
    const dest = card
      ? card.summary.kind === "Whole Foods"
        ? grocery
        : source
      : captured[0]!.orderKey === orderKey(source, orderId)
        ? source
        : grocery;
    if (!dest) return null;
    const destKey = orderKey(dest, orderId);
    const foreign = (row: { party: string | null; account?: string }) =>
      row.party !== source.ledgerPartyId ||
      (row.account !== undefined && row.account !== source.vendorAccountId);
    if (
      (card && foreign(card)) ||
      receipts.some(
        (row) => row.external === externalKey && row.orderKey !== destKey,
      ) ||
      receipts.some(
        (row) => row.orderKey === destKey && row.party !== source.ledgerPartyId,
      ) ||
      purchases.some(
        (row) =>
          row.orderId === orderId &&
          (row.vendor !== dest.vendorId ||
            (row.account && row.account !== dest.vendorAccountId)),
      ) ||
      tenders.some((row) => row.externalKey === externalKey && foreign(row)) ||
      prior.some((row) => row.externalKey === externalKey && foreign(row))
    )
      return null;
    return orderFacts(
      card?.summary,
      captured.find((row) => row.orderKey === destKey)?.extraction,
      tenders.find((row) => row.externalKey === externalKey)?.refunds ?? [],
    );
  };
  const orders = new Map(ids.map((id) => [id, factsFor(id)]));

  const accepted = new Map(
    prior
      .filter((row) => row.hold === null)
      .map((row) => [
        slot(row.evidence),
        { id: row.id as string | null, evidence: row.evidence, changed: false },
      ]),
  );
  const held = prior
    .filter((row) => row.hold !== null)
    .map(({ externalKey, evidence, hold }) => ({
      externalKey,
      evidence,
      hold,
    }));
  const holds: (typeof evidence.$inferInsert)[] = [];
  const counts = { saved: 0, replayed: 0, held: 0 };
  const read = items.map(compact);
  for (const item of read) {
    const facts = orders.get(item.orderId);
    if (!facts) {
      counts.held++;
      continue;
    }
    const externalKey = key(item.orderId);
    const current = accepted.get(slot(item));
    // Another spend already accepted, or one in this read that claims the
    // same tender under a different reference.
    const rival = rivalDebit(item, [
      ...read.filter(
        (other) =>
          other.kind === "gift_card" &&
          item.kind === "gift_card" &&
          other.amount === item.amount,
      ),
      ...[...accepted.values()].map((row) => row.evidence),
    ]);
    const verdict = judge(item, current?.evidence, facts, rival);
    if (verdict === "replay") counts.replayed++;
    else if ("save" in verdict) {
      counts.saved++;
      accepted.set(slot(item), {
        id: current?.id ?? null,
        evidence: verdict.save,
        changed: true,
      });
    } else {
      counts.held++;
      const known = held.filter((row) => row.externalKey === externalKey);
      if (
        known.length < MAX_HELD_PER_ORDER &&
        !known.some(
          (row) => row.hold === verdict.hold && isEqual(row.evidence, item),
        )
      ) {
        held.push({ externalKey, evidence: item, hold: verdict.hold });
        holds.push({
          externalKey,
          grantId,
          kind: item.kind,
          identity: identity(item),
          evidence: item,
          hold: verdict.hold,
        });
      }
    }
  }

  const changed = [...accepted.values()].filter((row) => row.changed);
  const rows = [
    ...changed
      .filter((row) => row.id === null)
      .map(({ evidence: item }) => ({
        externalKey: key(item.orderId),
        grantId,
        kind: item.kind,
        identity: identity(item),
        evidence: item,
      })),
    ...holds,
  ];
  if (rows.length) await q.insert(evidence).values(rows);
  for (const row of changed)
    if (row.id !== null)
      await q
        .update(evidence)
        .set({ evidence: row.evidence, grantId, observedAt: new Date() })
        .where(eq(evidence.id, row.id));
  return counts;
}

/** Accepted page evidence of one order, for the member it was filed under. */
export async function readPageEvidence(
  db: Database,
  partyId: LedgerPartyId,
  externalKey: string,
): Promise<PageEvidence[]> {
  const rows = await repositoryQueries(db)
    .select({ evidence: evidence.evidence })
    .from(evidence)
    .innerJoin(grant, eq(grant.id, evidence.grantId))
    .where(
      and(
        eq(evidence.externalKey, externalKey),
        eq(grant.ledgerPartyId, partyId),
        isNull(evidence.hold),
      ),
    )
    .orderBy(asc(evidence.kind), asc(evidence.identity));
  return rows.map((row) => row.evidence);
}
