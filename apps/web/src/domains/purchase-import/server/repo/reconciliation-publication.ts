import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId, type RunId } from "@cubby/schemas/identifiers";
import {
  importSourceKind,
  proposedImportFix,
} from "@cubby/schemas/purchase-import";
import { and, eq, sql, type SQL } from "drizzle-orm";

import {
  reconciliationFingerprint,
  sourceObservationOwnsPurchase,
} from "~/domains/purchase-import/server/repo/reconciliation-observations";
import {
  findVendorOrderOwner,
  vendorOrderOwners,
} from "~/domains/purchase-money/server/repo/order-identity";
import { matchingOrderIdSql } from "~/domains/purchase-money/server/repo/order-identity-sql";
import { lockPartySettlement } from "~/domains/purchase-money/server/repo/settlement-lock";
import {
  lockImportSourceClaimFamily,
  readImportSourceClaimFamily,
  readSourceFamilyOrder,
} from "~/domains/purchase-money/server/repo/source-claim-family";
import { publishImportReview } from "~/domains/run/server/repo/import-review-gaps";
import type { Database, DrizzleTransaction } from "~/server/db";
import { withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { acquireMoneyLock } from "~/server/db/money-lock";
import {
  ledgerParty,
  email,
  expense,
  purchase,
  importSourceOrder,
  sourceOrderObservation,
} from "~/server/db/schema";

export { refreshPurchaseReviews } from "./reconciliation-historical-publication";

type Observation = typeof sourceOrderObservation.$inferSelect;

const isAdjustment = (observation: Observation) => {
  const event = observation.extraction.candidate?.sourceEvent;
  const lines = observation.extraction.candidate?.lines ?? [];
  return (
    event === "refunded" ||
    event === "cancelled" ||
    (lines.length > 0 &&
      lines.every((line) => line.lineKind !== "principal") &&
      lines.some((line) => line.lineKind === "other_adjustment"))
  );
};

function observationFingerprint(observation: Observation, purchaseId: string) {
  return reconciliationFingerprint({
    source: {
      kind: observation.sourceKind,
      externalKey: observation.sourceExternalKey,
      checksum: observation.checksum,
    },
    orderKey: observation.orderKey,
    observationId: observation.id,
    purchaseId,
  });
}

const matchingPurchases = (vendor: SQL, order: SQL) => sql`
  SELECT p.id, p.shortcode FROM "Purchase" p
  WHERE ${notDeleted("p")} AND p."vendorId" = ${vendor}
    AND ${matchingOrderIdSql(sql`p."orderId"`, order)}
`;

const identityKey = (source: SQL, target: SQL, candidates: SQL) =>
  sql`jsonb_build_array(${source}, ${target}::text, ${candidates})::text`;

const stableObservationSource = (original: SQL) => sql`coalesce(
  ${original}."emailId"::text,
  concat(${original}."sourceKind", ':', ${original}."sourceExternalKey")
)`;

const rememberedIdentity = (key: SQL, owner: SQL) => sql`
  SELECT d.slot FROM "Decision" d
  WHERE d.field = 'importReview' AND d.value #>> '{review,ledgerPartyId}' = ${owner}::text
    AND (d.value #> '{answers,0,metadata,retainedOrderIdentity}') ? ${key}
  LIMIT 1
`;

const rememberedIdentityKeysSql = (owner: SQL, gate: SQL) => sql`
  SELECT DISTINCT d.slot, key.value AS "pairKey"
  FROM "Decision" d
  CROSS JOIN LATERAL jsonb_array_elements_text(
    CASE
      WHEN jsonb_typeof(d.value #> '{answers,0,metadata,retainedOrderIdentity}') = 'array'
        THEN d.value #> '{answers,0,metadata,retainedOrderIdentity}'
      ELSE '[]'::jsonb
    END
  ) AS key(value)
  WHERE ${gate}
    AND d.field = 'importReview'
    AND (d.value #>> '{review,ledgerPartyId}') = (${owner})::text
    AND d.value #> '{answers,0,metadata,retainedOrderIdentity}' IS NOT NULL
`;

const observationRivals = (target: SQL) => sql`
  SELECT p.id, p.shortcode,
    ${identityKey(stableObservationSource(sql`original`), target, sql`p.id`)} AS "pairKey"
  FROM (${matchingPurchases(sql`original."vendorId"`, sql`original.extraction#>>'{candidate,orderId}'`)}) p
  WHERE p.id <> ${target}
`;

export const unresolvedRivals = (target: SQL, remembered?: SQL) => sql`
  SELECT jsonb_agg(p.id ORDER BY p.id) AS ids,
    jsonb_agg(jsonb_build_object('id', p.id, 'code', p.shortcode, 'pairKey', p."pairKey") ORDER BY p.id) AS choices
  FROM (${observationRivals(target)}) p
  WHERE NOT EXISTS (${
    remembered
      ? sql`SELECT 1 FROM ${remembered} r WHERE r."pairKey" = p."pairKey"`
      : rememberedIdentity(sql`p."pairKey"`, sql`original."ledgerPartyId"`)
  })
  HAVING count(*) > 0
`;

async function rememberedObservationIdentity(
  tx: DrizzleTransaction,
  observationId: string,
  purchaseId: string,
) {
  const target = sql`${purchaseId}::uuid`;
  const { rows: remembered } = await tx.execute<{ slot: string }>(sql`
    WITH base AS MATERIALIZED (
      SELECT original.* FROM "SourceOrderObservation" original
      WHERE original.id = ${observationId}
    ),
    rivals AS MATERIALIZED (
      SELECT rival."pairKey"
      FROM base original
      CROSS JOIN LATERAL (${observationRivals(target)}) rival
    ),
    remembered AS MATERIALIZED (
      ${rememberedIdentityKeysSql(
        sql`SELECT "ledgerPartyId" FROM base LIMIT 1`,
        sql`EXISTS (SELECT 1 FROM rivals)`,
      )}
    )
    SELECT stored.slot
    FROM rivals rival
    JOIN remembered stored ON stored."pairKey" = rival."pairKey"
    WHERE NOT EXISTS (
      SELECT 1 FROM rivals un
      WHERE NOT EXISTS (SELECT 1 FROM remembered m WHERE m."pairKey" = un."pairKey")
    )
    LIMIT 1
  `);
  return remembered[0]?.slot.slice("work:import-review:".length);
}

export const firstOrderItemisationSql = (target: SQL) => sql`(
  (original."emailId" IS NOT NULL OR original."sourceKind" = ${"mail_message"})
  AND coalesce(original.extraction#>>'{candidate,sourceEvent}', '') NOT IN (${"refunded"}, ${"cancelled"})
  AND NOT (
    EXISTS (SELECT FROM jsonb_array_elements(original.extraction#>'{candidate,lines}') item
      WHERE item->>'lineKind' = ${"other_adjustment"})
    AND NOT EXISTS (SELECT FROM jsonb_array_elements(original.extraction#>'{candidate,lines}') item
      WHERE item->>'lineKind' = ${"principal"})
  )
  AND NOT EXISTS (
    SELECT FROM "Expense" line WHERE line."purchaseId" = ${target}
      AND line."lineBasis" = ${"item_line"} AND ${notDeleted("line")}
  )
)`;

async function recordedOrderDisposition(
  tx: DrizzleTransaction,
  observation: Observation,
  id: string,
) {
  const orderId = observation.extraction.candidate?.orderId;
  if (orderId) {
    const owner = await findVendorOrderOwner(tx, {
      vendorId: observation.vendorId,
      orderId,
    });
    if (vendorOrderOwners(owner).some((row) => row.id !== id))
      return "identity";
  }
  if (isAdjustment(observation)) return "review";
  const purchaseId = parseEntityId("purchase", id);
  const [target] = await tx
    .select({ createdAt: purchase.createdAt })
    .from(purchase)
    .where(and(eq(purchase.id, purchaseId), notDeleted(purchase)))
    .for("share");
  if (!target) return "review";
  const [history] = await tx
    .select({
      at: sql<Date | null>`min(${importSourceOrder.createdAt})`.mapWith(
        importSourceOrder.createdAt,
      ),
    })
    .from(importSourceOrder)
    .where(eq(importSourceOrder.purchaseId, purchaseId));
  const [item] = await tx
    .select({ id: expense.id })
    .from(expense)
    .where(
      and(
        eq(expense.purchaseId, purchaseId),
        eq(expense.lineBasis, "item_line"),
        notDeleted(expense),
      ),
    )
    .limit(1);
  if (!history?.at && !item) return "review";
  // Observation creation dates the import, not receipt of the original evidence.
  if (!observation.emailId) return "review";
  const [original] = await tx
    .select({ receivedAt: email.receivedAt })
    .from(email)
    .where(
      and(
        eq(email.id, observation.emailId),
        eq(email.ledgerPartyId, observation.ledgerPartyId!),
        notDeleted(email),
      ),
    );
  const acceptedAt = history?.at ? new Date(history.at) : target.createdAt;
  return original?.receivedAt && original.receivedAt <= acceptedAt
    ? "keep"
    : "review";
}

/** A held capture enters the existing member financial review without accepting its money. */
export async function publishSourceOrderReconciliation(
  db: Database,
  input: { observationId: string; purchaseId: string; runId: RunId },
  actor: ActorContext,
) {
  return withTransaction(db, async (tx) => {
    await acquireMoneyLock(tx);
    const [owned] = await tx
      .select({ observation: sourceOrderObservation })
      .from(sourceOrderObservation)
      .innerJoin(
        ledgerParty,
        and(
          eq(ledgerParty.id, sourceOrderObservation.ledgerPartyId),
          eq(ledgerParty.userId, actor.userId),
          notDeleted(ledgerParty),
        ),
      )
      .where(eq(sourceOrderObservation.id, input.observationId));
    const observation = owned?.observation;
    const purchaseId = parseEntityId("purchase", input.purchaseId);
    if (
      !observation?.ledgerPartyId ||
      !(await sourceObservationOwnsPurchase(tx, observation, purchaseId))
    )
      throw new Error(
        "The held source no longer belongs to this member and Purchase",
      );
    const source = {
      kind: importSourceKind.parse(observation.sourceKind),
      externalKey: observation.sourceExternalKey,
      checksum: observation.checksum,
    };
    await lockPartySettlement(
      tx,
      parseEntityId("ledgerParty", observation.ledgerPartyId),
    );
    const disposition = await recordedOrderDisposition(
      tx,
      observation,
      purchaseId,
    );
    if (disposition === "identity") {
      const remembered = await rememberedObservationIdentity(
        tx,
        observation.id,
        purchaseId,
      );
      if (remembered) return { id: remembered, created: false, open: false };
    }
    const identity = {
      ledgerPartyId: observation.ledgerPartyId,
      kind: source.kind,
      externalKey: source.externalKey,
    };
    const family =
      disposition !== "review"
        ? null
        : ((await readImportSourceClaimFamily(tx, identity, {
            lock: "update",
            writable: true,
          })) ??
          (await lockImportSourceClaimFamily(tx, {
            ...identity,
            checksum: observation.checksum,
            firstRunId: observation.runId ?? input.runId,
            lastRunId: input.runId,
            vendorAccountId: null,
          })));
    const accepted = family
      ? await readSourceFamilyOrder(tx, family, observation.orderKey, "update")
      : null;
    if (accepted && accepted.association.purchaseId !== purchaseId)
      throw new Error(
        "The source review changed its accepted Purchase identity",
      );
    const evidenceFingerprint = await observationFingerprint(
      observation,
      purchaseId,
    );
    const publication = await publishImportReview(
      tx,
      {
        runId: input.runId,
        ledgerPartyId: observation.ledgerPartyId,
        entityKind: "purchase",
        entityId: purchaseId,
        kind: "source_financial_changed",
        summary: "Review source evidence against recorded spending.",
        evidenceFingerprint,
        proposedFix: proposedImportFix.parse({
          kind: "reconcile_source_order",
          purchaseId,
          source,
          orderKey: observation.orderKey,
          acceptedChecksum: accepted?.association.checksum ?? null,
          proposedExtraction: observation.extraction,
          observationId: observation.id,
          reviewedFingerprint: evidenceFingerprint,
        }),
      },
      disposition === "keep",
    );
    return publication;
  });
}

/** Publish the order phase's review when this source cannot replace accepted spending. */
export async function publishHeldOrderReview(
  database: Database,
  input: {
    sourceReviews: ReadonlySet<string>;
    observation: typeof sourceOrderObservation.$inferSelect;
    target: { id: string } | undefined;
    outcome: string;
    runId: RunId;
    actor: ActorContext;
  },
) {
  const { observation, target } = input;
  if (
    input.outcome !== "conflict" ||
    !target ||
    !input.sourceReviews.has(observation.id) ||
    observation.extraction.candidate?.currency !== "USD"
  )
    return undefined;
  const review = await publishSourceOrderReconciliation(
    database,
    {
      observationId: observation.id,
      purchaseId: target.id,
      runId: input.runId,
    },
    input.actor,
  );
  return Number(review.created);
}
