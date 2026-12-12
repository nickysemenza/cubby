import {
  retailerIntakeExternalKey,
  type HistorySummary,
} from "@cubby/schemas/retailer-intake";
import { and, desc, eq, inArray, or, isNull, sql } from "drizzle-orm";
import { isEqual } from "es-toolkit";

import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  retailerCaptureGrant as grant,
  retailerOrderSummary as summary,
} from "~/server/db/retailer-capture-schema";
import {
  purchase,
  sourceOrderObservation as observation,
} from "~/server/db/schema";
import { sourceOrderKey } from "~/server/domains/purchase-money/repo/source-order-key";

import { lockCapture, receiptBinding, type CaptureBinding } from "./grants";
import { readHistoryGaps, type ReadyOrder } from "./history-gaps";

const key = (id: string) => retailerIntakeExternalKey("amazon", id);

export async function summaryConflict(
  db: Database,
  source: CaptureBinding,
  orderId: string,
  grocery: boolean,
) {
  const [saved] = await repositoryQueries(db)
    .select({
      account: grant.vendorAccountId,

      party: grant.ledgerPartyId,
      summary: summary.summary,
    })
    .from(summary)
    .innerJoin(grant, eq(summary.grantId, grant.id))
    .where(eq(summary.externalKey, key(orderId)));
  return (
    !!saved &&
    (saved.account !== source.vendorAccountId ||
      saved.party !== source.ledgerPartyId ||
      (saved.summary.kind === "Whole Foods") !== grocery)
  );
}

// History never calls a money writer. Take the same order locks as detail
// intake, in a fixed order before locking the grant, and batch the reads.
// `gaps` has one entry per order that is not held and has a ready receipt;
// the client asks again after it captures to have them reassessed.
export async function recordHistory(
  db: Database,
  source: CaptureBinding,
  grantId: string,
  orders: HistorySummary[],
) {
  const q = repositoryQueries(db);
  const grocery = orders.some((o) => o.kind === "Whole Foods")
    ? await receiptBinding(
        db,
        source,
        "https://www.amazon.com/fopo/order-details",
      )
    : null;
  const target = (o: HistorySummary) =>
    o.kind === "Whole Foods" ? grocery : source;
  const keys = orders.flatMap((o) => {
    const dest = target(o);
    return dest
      ? [sourceOrderKey({ vendorId: dest.vendorId, orderId: o.orderId })]
      : [];
  });
  const ids = orders.map((o) => o.orderId);
  const externalKeys = ids.map(key);
  const denied = await lockCapture(
    db,
    source,
    grocery ?? source,
    [...keys, ...externalKeys],
    grantId,
  );
  if (denied) return denied;
  if (
    grocery &&
    (
      await receiptBinding(
        db,
        source,
        "https://www.amazon.com/fopo/order-details",
      )
    )?.vendorAccountId !== grocery.vendorAccountId
  )
    return "account_conflict" as const;
  const prior = await q
    .select({
      account: grant.vendorAccountId,
      needsReceipt: summary.needsReceipt,
      grantId: grant.id,
      party: grant.ledgerPartyId,
      summary: summary.summary,
    })
    .from(summary)
    .innerJoin(grant, eq(summary.grantId, grant.id))
    .where(inArray(summary.externalKey, externalKeys));
  const receipts = await q
    .select({
      id: observation.id,
      orderKey: observation.orderKey,
      party: observation.ledgerPartyId,
      external: observation.sourceExternalKey,
      extraction: observation.extraction,
      purchaseId: observation.purchaseId,
    })
    .from(observation)
    .where(
      or(
        inArray(observation.orderKey, keys),
        inArray(observation.sourceExternalKey, externalKeys),
      ),
    )
    .orderBy(desc(observation.createdAt));
  const purchases = await q
    .select({
      pk: purchase.id,
      vendor: purchase.vendorId,
      account: purchase.vendorAccountId,
      id: purchase.orderId,
      disposition: purchase.lifecycleDisposition,
    })
    .from(purchase)
    .where(and(inArray(purchase.orderId, ids), isNull(purchase.deletedAt)));
  const missing: string[] = [],
    held: string[] = [];
  const rows = [];
  const ready: ReadyOrder[] = [];
  const ownedGrants = new Set([grantId]);
  for (const order of orders) {
    const dest = target(order);
    const saved = prior.find((r) => r.summary.orderId === order.orderId);
    const externalKey = key(order.orderId);
    const matches = dest
      ? receipts.filter(
          (r) =>
            r.orderKey ===
            sourceOrderKey({ vendorId: dest.vendorId, orderId: order.orderId }),
        )
      : [];
    if (
      !dest ||
      (saved &&
        (saved.account !== source.vendorAccountId ||
          saved.party !== source.ledgerPartyId ||
          saved.summary.kind !== order.kind)) ||
      receipts.some(
        (r) => r.external === externalKey && !matches.includes(r),
      ) ||
      matches.some((r) => r.party !== source.ledgerPartyId) ||
      purchases.some(
        (p) =>
          p.id === order.orderId &&
          (p.vendor !== dest.vendorId ||
            (p.account && p.account !== dest.vendorAccountId)),
      )
    ) {
      held.push(order.orderId);
      continue;
    }
    if (saved) ownedGrants.add(saved.grantId);
    const latest = matches.find((r) => r.external === externalKey)?.extraction;
    const data = latest?.candidate;
    const legacyGift = data?.lines.some(
      (line) =>
        /gift[ -]?card (amount|applied)/iu.test(line.title) &&
        (line.amount ?? 0) < 0,
    );
    const needsReceipt = !!(
      saved?.needsReceipt ||
      latest?.status !== "ready" ||
      !data?.lines.length ||
      legacyGift ||
      (order.returnStatus &&
        order.returnStatus !== saved?.summary.returnStatus) ||
      (saved && order.total !== null && order.total !== saved.summary.total)
    );
    if (needsReceipt) missing.push(order.orderId);
    if (latest?.status === "ready" && data?.lines.length)
      ready.push({
        order,
        externalKey,
        receipt: latest,
        observationIds: matches.map((r) => r.id),
        // Strictly this member's: booked to the destination account, or the
        // Purchase one of their own observations of this order settled to.
        purchases: purchases
          .filter(
            (p) =>
              p.id === order.orderId &&
              p.vendor === dest.vendorId &&
              (p.account === dest.vendorAccountId ||
                matches.some((r) => r.purchaseId === p.pk)),
          )
          .map((p) => ({ id: p.pk, disposition: p.disposition })),
      });
    if (
      !saved ||
      needsReceipt !== saved.needsReceipt ||
      !isEqual(saved.summary, order)
    )
      rows.push({ externalKey, grantId, summary: order, needsReceipt });
  }
  if (rows.length)
    await q
      .insert(summary)
      .values(rows)
      .onConflictDoUpdate({
        target: summary.externalKey,
        set: {
          grantId,
          summary: sql`excluded.summary`,
          needsReceipt: sql`excluded."needsReceipt"`,
          observedAt: sql`now()`,
        },
        setWhere: inArray(summary.grantId, [...ownedGrants]),
      });
  return { missing, held, gaps: await readHistoryGaps(db, source, ready) };
}

/** Only an accepted detail read acknowledges the refresh, including an
 * unchanged replay when a list changed but printed order facts did not. */
export async function acknowledgeHistoryReceipt(
  db: Database,
  externalKey: string,
) {
  await repositoryQueries(db)
    .update(summary)
    .set({ needsReceipt: false })
    .where(
      and(eq(summary.externalKey, externalKey), eq(summary.needsReceipt, true)),
    );
}
