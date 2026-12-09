import type { ActorContext } from "@cubby/schemas/context";
import { retainedMailClassificationWait } from "@cubby/schemas/mailbox-research";
import type {
  RecoverMailTrackingInput,
  RecoverMailTrackingOut,
} from "@cubby/schemas/maintenance";
import { and, eq, isNull, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { email, shipment } from "~/server/db/schema";
import { reconcileEmail } from "~/server/domains/email/repo/reconcile-email";
import { requireMemberControl } from "~/server/domains/run/repo/agent-capabilities";
import { resolveCarrierName } from "~/server/domains/shipment/repo/carrier-evidence";
import {
  carrierFromNumber,
  normalizeTrackingNumber,
} from "~/server/domains/shipment/repo/carrier-recognition";
import { CARRIER_FIELD } from "~/server/domains/shipment/repo/packet-gaps";
import { updateShipmentWhere } from "~/server/domains/shipment/repo/shipment-mutations";
import { recordChange } from "~/server/generic/changes/repo/change";

const QUOTE_PROOF_EXCEPTION =
  "Isolated classification exception: A quote could not be verified against this Email.";

/** Settle-or-skip pages are re-read each call, so `remaining` is the backlog after it. */
const step = (matched: number, applied: number, total: number) => ({
  matched,
  applied,
  remaining: Math.max(total - applied, 0),
});

/**
 * An `unrelated` Email no Run holds belongs `completed`. Reconciliation owns
 * that transition (`reconcile-email.ts`), so each one reconciles rather than
 * having its status written here.
 */
async function drainUnrelatedPending(
  db: Database,
  input: RecoverMailTrackingInput,
) {
  const stuck = and(
    notDeleted(email),
    eq(email.classification, "unrelated"),
    eq(email.status, "pending"),
    isNull(email.runId),
  );
  const [{ total } = { total: 0 }] = await getDb(db)
    .select({ total: sql<number>`count(*)::int` })
    .from(email)
    .where(stuck);
  const rows = await getDb(db)
    .select({ id: email.id })
    .from(email)
    .where(stuck)
    .orderBy(email.id)
    .limit(input.batchSize);
  if (input.dryRun) return step(rows.length, 0, total);
  let applied = 0;
  for (const row of rows) {
    const result = await reconcileEmail(db, row.id);
    if (result?.kind === "reconciled" && result.status === "completed")
      applied += 1;
  }
  return step(rows.length, applied, total);
}

/**
 * A Shipment without a carrier whose tracking number alone names one takes
 * that carrier's Vendor. A member's carrier decision (set or cleared) wins.
 */
async function recognizeShipmentCarriers(
  db: Database,
  input: RecoverMailTrackingInput,
) {
  const open = and(
    notDeleted(shipment),
    isNull(shipment.carrierId),
    sql`${shipment.trackingNumber} IS NOT NULL`,
    sql`NOT EXISTS (SELECT 1 FROM "Decision" d WHERE d.channel = ${"assignment"}
      AND d.subject = 'shipment:' || ${shipment.id}::text AND d.slot = ${CARRIER_FIELD})`,
  );
  const rows = await getDb(db)
    .select({ id: shipment.id, trackingNumber: shipment.trackingNumber })
    .from(shipment)
    .where(open)
    .orderBy(shipment.id);
  const vendors = new Map<
    string,
    Awaited<ReturnType<typeof resolveCarrierName>>
  >();
  const missingVendors = new Set<string>();
  const recognized: {
    id: typeof shipment.$inferSelect.id;
    carrierId: NonNullable<typeof shipment.$inferSelect.carrierId>;
  }[] = [];
  for (const row of rows) {
    if (!row.trackingNumber) continue;
    const family = carrierFromNumber(
      normalizeTrackingNumber(row.trackingNumber),
    );
    if (!family) continue;
    if (!vendors.has(family))
      vendors.set(family, await resolveCarrierName(db, family));
    const carrier = vendors.get(family);
    if (!carrier) {
      missingVendors.add(family);
      continue;
    }
    recognized.push({ id: row.id, carrierId: carrier.id });
  }
  const page = recognized.slice(0, input.batchSize);
  let applied = 0;
  if (!input.dryRun)
    for (const row of page) {
      const updated = await updateShipmentWhere(
        db,
        { carrierId: row.carrierId },
        and(eq(shipment.id, row.id), isNull(shipment.carrierId)),
      );
      if (updated.some((entry) => entry.carrierId === row.carrierId))
        applied += 1;
    }
  return {
    ...step(page.length, applied, recognized.length),
    missingVendors: [...missingVendors].sort(),
  };
}

/**
 * Recent `unsettled` Emails return to discovery with a fresh admission budget:
 * the faults that stranded them (transient coordinator ends, proof failures)
 * are fixed, so the same evidence deserves another import.
 */
async function requeueRecentUnsettled(
  db: Database,
  input: RecoverMailTrackingInput,
) {
  if (input.requeueDays === 0) return step(0, 0, 0);
  const recent = and(
    notDeleted(email),
    eq(email.status, "unsettled"),
    sql`${email.receivedAt} >= now() - make_interval(days => ${input.requeueDays})`,
    // A Run still working the Email keeps it.
    sql`NOT EXISTS (SELECT 1 FROM "Run" holder WHERE holder.id = ${email.runId}
      AND holder.status IN (${"running"}, ${"paused"}, ${"paused_auth"}, ${"paused_offline"})
      AND ${notDeleted("holder")})`,
  );
  const [{ total } = { total: 0 }] = await getDb(db)
    .select({ total: sql<number>`count(*)::int` })
    .from(email)
    .where(recent);
  const rows = await getDb(db)
    .select({ id: email.id })
    .from(email)
    .where(recent)
    .orderBy(email.id)
    .limit(input.batchSize);
  if (input.dryRun || !rows.length) return step(rows.length, 0, total);
  const released = await getDb(db)
    .update(email)
    .set({
      runId: null,
      status: "pending",
      importAttempts: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        recent,
        sql`${email.id} = ANY(${uuidArrayParam(rows.map((row) => row.id))})`,
      ),
    )
    .returning({ id: email.id });
  if (released.length)
    await recordChange(db, { kind: "source", categories: ["email"] });
  for (const row of released) await reconcileEmail(db, row.id);
  return step(rows.length, released.length, total);
}

async function countProofRetryEligible(db: Database) {
  const [{ total } = { total: 0 }] = await getDb(db)
    .select({ total: sql<number>`count(*)::int` })
    .from(email)
    .where(
      and(
        notDeleted(email),
        eq(email.classification, "uncertain"),
        sql`${email.classificationReason} IN (${retainedMailClassificationWait.invalid_evidence}, ${QUOTE_PROOF_EXCEPTION})`,
      ),
    );
  return total;
}

/** See `recoverMailTrackingInputSchema`. */
export async function recoverMailTracking(
  db: Database,
  actor: ActorContext,
  input: RecoverMailTrackingInput,
): Promise<RecoverMailTrackingOut> {
  requireMemberControl(actor);
  const skipped = { ...step(0, 0, 0) };
  return {
    dryRun: input.dryRun,
    drainedUnrelated: input.drainUnrelated
      ? await drainUnrelatedPending(db, input)
      : skipped,
    carriers: input.recognizeCarriers
      ? await recognizeShipmentCarriers(db, input)
      : { ...skipped, missingVendors: [] },
    requeuedUnsettled: await requeueRecentUnsettled(db, input),
    proofRetryEligible: await countProofRetryEligible(db),
  };
}
