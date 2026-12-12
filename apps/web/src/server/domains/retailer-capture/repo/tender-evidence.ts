import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import type { RetailerIntakeOrder } from "@cubby/schemas/retailer-intake";
import { eq } from "drizzle-orm";

import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  retailerCaptureGrant as grant,
  retailerTenderEvidence as tender,
} from "~/server/db/retailer-capture-schema";

import type { SettleCapturedReceiptResult } from "./settle-receipt";

// Caller holds the capture lock. Keep prior returns when a subsequent page
// omits them. Only safe policy codes leave the writer.
export async function retainTenderEvidence(
  db: Database,
  grantId: string,
  party: LedgerPartyId,
  externalKey: string,
  order: RetailerIntakeOrder,
  result: SettleCapturedReceiptResult,
) {
  const q = repositoryQueries(db);
  const [prior] = await q
    .select({
      party: grant.ledgerPartyId,
      refunds: tender.refunds,
      giftHold: tender.giftHold,
    })
    .from(tender)
    .innerJoin(grant, eq(grant.id, tender.grantId))
    .where(eq(tender.externalKey, externalKey));
  if (prior && prior.party !== party)
    throw new Error("Receipt ownership changed");
  const events = new Map(
    (prior?.refunds ?? []).map((row) => [row.reference, row]),
  );
  for (const credit of order.giftCardRefunds ?? []) {
    const outcome = result.refunds.find(
      (r) => r.reference === credit.reference,
    );
    events.set(credit.reference, {
      ...credit,
      hold: outcome?.status === "held" ? outcome.reason : null,
    });
  }
  const fields = {
    grantId,
    refunds: [...events.values()],
    giftHold: result.giftCard
      ? result.giftCard.status === "held"
        ? result.giftCard.reason
        : null
      : (prior?.giftHold ?? null),
  };
  await q
    .insert(tender)
    .values({ externalKey, ...fields })
    .onConflictDoUpdate({ target: tender.externalKey, set: fields });
}
