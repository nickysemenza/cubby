import type { ActorContext } from "@cubby/schemas/context";
import type {
  RecoverMailTrackingInput,
  RecoverMailTrackingOut,
} from "@cubby/schemas/maintenance";

import { requireMemberControl } from "~/domains/run/server/repo/agent-capabilities";
import type { Database } from "~/server/db";

import {
  backfillShopParcelItems,
  carrierFeedEmailPage,
  countProofRetryEligible,
  drainUnrelatedPending,
  readCarrierFeedMail,
  recognizeShipmentCarriers,
  recordCarrierFeedParcels,
  refreshStaleShipmentSnapshots,
  requeueRecentUnsettled,
  step,
} from "../repo/mail-tracking-recovery";
import {
  carrierNoticePacket,
  carrierNotices,
} from "../service/mail-import-rule";

/**
 * Re-reads carrier-feed Emails the feed rules still owe evidence
 * (`carrierFeedEmailPage`) with the current feed rules and records every
 * parcel each lists. Reading stores the signals and recording releases the
 * Email `related` with each forecast's estimate, so a re-read Email leaves
 * the backlog.
 */
async function reprocessCarrierFeeds(
  db: Database,
  actor: ActorContext,
  input: RecoverMailTrackingInput,
) {
  const { total, rows } = await carrierFeedEmailPage(db, input);
  if (input.dryRun) return { ...step(rows.length, 0, total), parcels: 0 };
  let applied = 0;
  let parcels = 0;
  for (const row of rows) {
    const mail = await readCarrierFeedMail(db, row);
    if (!mail) continue;
    const recorded = await recordCarrierFeedParcels(
      db,
      actor,
      row,
      carrierNotices(mail).map(carrierNoticePacket),
    );
    if (recorded) applied += 1;
    parcels += recorded;
  }
  return {
    matched: rows.length,
    applied,
    remaining: rows.length
      ? (await carrierFeedEmailPage(db, input)).total
      : total,
    parcels,
  };
}

/** See `recoverMailTrackingInputSchema`. */
export async function recoverMailTracking(
  db: Database,
  actor: ActorContext,
  input: RecoverMailTrackingInput,
): Promise<RecoverMailTrackingOut> {
  requireMemberControl(actor);
  const skipped = step(0, 0, 0);
  return {
    dryRun: input.dryRun,
    drainedUnrelated: input.drainUnrelated
      ? await drainUnrelatedPending(db, input)
      : skipped,
    carriers: input.recognizeCarriers
      ? await recognizeShipmentCarriers(db, input)
      : { ...skipped, missingVendors: [] },
    requeuedUnsettled: await requeueRecentUnsettled(db, input),
    shopItems: input.backfillShopItems
      ? await backfillShopParcelItems(db, actor, input)
      : skipped,
    staleSnapshots: input.refreshStaleShipmentSnapshots
      ? await refreshStaleShipmentSnapshots(db, input)
      : skipped,
    carrierFeeds: input.reprocessCarrierFeeds
      ? await reprocessCarrierFeeds(db, actor, input)
      : { ...skipped, parcels: 0 },
    proofRetryEligible: await countProofRetryEligible(db),
  };
}
