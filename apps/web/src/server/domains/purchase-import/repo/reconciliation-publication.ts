import type { ActorContext } from "@cubby/schemas/context";
import { entitySchema } from "@cubby/schemas/entity";
import { parseEntityId, type RunId } from "@cubby/schemas/identifiers";
import {
  importSourceKind,
  proposedImportFix,
  storedImportFix,
} from "@cubby/schemas/purchase-import";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  ledgerParty,
  email,
  expense,
  purchase,
  importSourceOrder,
  sourceOrderObservation,
} from "~/server/db/schema";
import { itemiseRecordedSourceOrder } from "~/server/domains/purchase-import/repo/reconciliation";
import {
  reconciliationFingerprint,
  sourceObservationOwnsPurchase,
} from "~/server/domains/purchase-import/repo/reconciliation-observations";
import { reviewedOrderPurchaseField } from "~/server/domains/purchase-money/policy/payment-keys";
import {
  findVendorOrderOwner,
  vendorOrderOwners,
} from "~/server/domains/purchase-money/repo/order-identity";
import {
  matchingOrderIdSql,
  normalizedOrderIdSql,
} from "~/server/domains/purchase-money/repo/order-identity-sql";
import { lockPartySettlement } from "~/server/domains/purchase-money/repo/settlement-lock";
import {
  lockImportSourceClaimFamily,
  readImportSourceClaimFamily,
  readSourceFamilyOrder,
} from "~/server/domains/purchase-money/repo/source-claim-family";
import {
  publishImportReview,
  keepRecordedImportReview,
  lockImportReview,
  answerImportReview,
} from "~/server/domains/run/repo/import-review-gaps";
import {
  findingHasExpired,
  importReviewHistory as runFinding,
  importReviewRows,
} from "~/server/domains/run/repo/import-review-read";
import { reportServerError } from "~/server/errors/report-error";
import { decide, scheduleMachineryPass } from "~/server/kernel/api";
import { classifyWorkFailure, stopsPage } from "~/server/kernel/failure";
import { enterWriteTransaction } from "~/server/kernel/gate";
import { RECORDED_ORDER_HISTORY_PASS } from "~/server/workflows/pass-names";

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

const reviewRows = importReviewRows("review");
const original = alias(sourceOrderObservation, "original");

const matchingPurchases = (vendor: SQL, order: SQL) => sql`
  SELECT p.id, p.shortcode FROM "Purchase" p
  WHERE ${notDeleted("p")} AND p."vendorId" = ${vendor}
    AND ${matchingOrderIdSql(sql`p."orderId"`, order)}
`;

export const RETAINED_ORDER_IDENTITY_FIELD = "retainedOrderIdentity";
export const retainedOrderIdentityChoice = z.object({
  kind: z.enum(["use_order_key", "keep_recorded"]),
  purchase: z.string(),
  fingerprint: z.string(),
});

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

async function identityFindings(db: Database, partyId: string) {
  const { rows } = await getDb(db).execute<{
    id: string;
    shortcode: string;
    observation: string;
    fingerprint: string;
    since: string;
    identity: string;
    scope: string;
    firstOrder: boolean;
    choices: { id: string; code: string; pairKey: string }[];
  }>(sql`
    WITH active_reviews AS MATERIALIZED (
      SELECT
        review.id AS "reviewId",
        target.id AS "targetId",
        target.shortcode,
        original.id,
        original."ledgerPartyId",
        original."vendorId",
        original."emailId",
        original."sourceKind",
        original."sourceExternalKey",
        original.extraction,
        review."evidenceFingerprint" AS fingerprint,
        review."createdAt"
      FROM ${reviewRows}
      JOIN "SourceOrderObservation" original
        ON original.id = CASE WHEN pg_input_is_valid(review."proposedFix"->>'observationId', ${"uuid"})
          THEN (review."proposedFix"->>'observationId')::uuid END
        AND original."ledgerPartyId" = review."ledgerPartyId"
        AND original.checksum = review."proposedFix"#>>'{source,checksum}'
      JOIN "Purchase" target ON target.id = review."entityId" AND ${notDeleted("target")}
      WHERE review.active AND review."ledgerPartyId" = ${partyId}::uuid
        AND review."entityKind" = ${entitySchema.enum.purchase}
        AND review."proposedFix"->>'kind' = 'reconcile_source_order'
        AND (review."expiresAt" IS NULL OR review."expiresAt" > now() AT TIME ZONE 'UTC')
    ),
    remembered AS MATERIALIZED (
      ${rememberedIdentityKeysSql(
        sql`${partyId}::uuid`,
        sql`EXISTS (SELECT 1 FROM active_reviews)`,
      )}
    )
    SELECT original."reviewId" AS id, original.shortcode, original.id AS observation,
      original.fingerprint, rival.choices, basis.identity,
      ${firstOrderItemisationSql(sql`original."targetId"`)} AS "firstOrder",
      to_char(original."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS since,
      concat('order:vendor:', original."vendorId", ':', ${normalizedOrderIdSql(sql`original.extraction#>>'{candidate,orderId}'`)}) AS scope
    FROM active_reviews original
    CROSS JOIN LATERAL (${unresolvedRivals(sql`original."targetId"`, sql`remembered`)}) rival
    CROSS JOIN LATERAL (SELECT ${identityKey(stableObservationSource(sql`original`), sql`original."targetId"`, sql`rival.ids`)} AS identity) basis
    ORDER BY original."createdAt", original."reviewId"
  `);
  return rows;
}

export async function retainedOrderIdentityOffers(
  db: Database,
  partyId: string,
): Promise<
  NonNullable<import("~/server/kernel/work").NeedsYouOptions["additional"]>
> {
  const groups = new Set<string>();
  return (await identityFindings(db, partyId)).flatMap((row) => {
    const key = row.identity;
    if (groups.has(key)) return [];
    groups.add(key);
    const action = {
      channel: "assignment" as const,
      kind: "set" as const,
      subject: `orderObservation:${row.observation}`,
      field: RETAINED_ORDER_IDENTITY_FIELD,
    };
    return [
      {
        entity: "purchase" as const,
        shortcode: row.shortcode,
        cohort: key,
        firstGap: "Which Purchase does this order Email belong to?",
        since: row.since,
        reconciler: "importReview",
        gapKind: "decision" as const,
        workClass: "member_hold" as const,
        holdKind: "identity_ambiguity" as const,
        actions: [
          {
            ...action,
            label: "Keep as recorded",
            value: {
              kind: "keep_recorded",
              purchase: row.shortcode,
              fingerprint: row.fingerprint,
            },
          },
          ...row.choices.map((purchase) => ({
            ...action,
            label: `Use ${purchase.code}`,
            value: {
              kind: "use_order_key",
              purchase: purchase.code,
              fingerprint: row.fingerprint,
            },
          })),
        ] as const,
      },
    ];
  });
}

export async function answerRetainedOrderIdentity(
  db: Database,
  actor: ActorContext,
  partyId: string,
  shortcode: string,
  subject: string | null | undefined,
  choice: z.infer<typeof retainedOrderIdentityChoice>,
) {
  return withTransaction(db, async (tx) => {
    await enterWriteTransaction(tx, { lane: "money", mode: "member" });
    await lockPartySettlement(tx, parseEntityId("ledgerParty", partyId));
    const rows = await identityFindings(databaseForTransaction(tx), partyId);
    const selected = rows.find(
      (row) =>
        row.shortcode === shortcode &&
        subject === `orderObservation:${row.observation}`,
    );
    const chosen = selected?.choices.find(
      ({ code }) => code === choice.purchase,
    );
    if (
      !selected ||
      selected.fingerprint !== choice.fingerprint ||
      (choice.kind === "use_order_key"
        ? !chosen
        : choice.purchase !== selected.shortcode)
    )
      throw new Error(
        "The retained order question changed. Refresh before answering.",
      );
    const group = rows.filter((row) => row.identity === selected.identity);
    const metadata = {
      retainedOrderIdentity: selected.choices.map((row) => row.pairKey),
    };
    const decisions =
      choice.kind === "use_order_key"
        ? await decide(
            databaseForTransaction(tx),
            actor,
            group.map((row) => ({
              channel: "assignment" as const,
              kind: "set" as const,
              subject: `orderObservation:${row.observation}`,
              field: reviewedOrderPurchaseField,
              value: chosen!.id,
              scopes: [{ kind: "purchaseEvent", key: row.scope }],
            })),
          )
        : [];
    for (const row of group) {
      if (choice.kind === "keep_recorded")
        await keepRecordedImportReview(
          tx,
          row.id,
          row.fingerprint,
          actor.userId,
          metadata,
          row.fingerprint,
          row.firstOrder,
        );
      else
        await answerImportReview(tx, row.id, {
          verdict: "dismissed",
          intent: "history",
          actorUserId: actor.userId,
          status: "superseded",
          metadata,
        });
    }
    return { decisions };
  });
}

export async function keepRecordedOrderReviewPage(
  db: Database,
  after?: string,
  pageTransaction: import("~/server/kernel/api").PassPageTransaction = (work) =>
    work(db),
) {
  const limit = 20;
  const { rows } = await getDb(db).execute<{ id: string; partyId: string }>(sql`
    SELECT review.id, party.id AS "partyId"
    FROM ${reviewRows} JOIN "LedgerParty" party ON party.id = review."ledgerPartyId"
    WHERE review.active AND review."entityKind" = ${entitySchema.enum.purchase}
      AND review."proposedFix"->>'kind' = 'reconcile_source_order'
      AND review."proposedFix"->>'observationId' IS NOT NULL
      AND ${notDeleted("party")} AND party."userId" IS NOT NULL
      ${after ? sql`AND review.id > ${after}::uuid` : sql``}
    ORDER BY review.id LIMIT ${limit}
  `);
  for (const row of rows) {
    try {
      await pageTransaction((pageDb) =>
        withTransaction(pageDb, async (tx) => {
          await enterWriteTransaction(tx, {
            lane: "money",
            mode: "background",
          });
          await lockPartySettlement(
            tx,
            parseEntityId("ledgerParty", row.partyId),
          );
          await lockImportReview(tx, row.id);
          const [finding] = await tx
            .select()
            .from(runFinding)
            .where(and(eq(runFinding.id, row.id), eq(runFinding.active, true)));
          const fix = storedImportFix.safeParse(finding?.proposedFix).data;
          if (
            !finding ||
            fix?.kind !== "reconcile_source_order" ||
            !fix.observationId ||
            finding.ledgerPartyId !== row.partyId ||
            fix.purchaseId !== finding.entityId ||
            fix.retainedPreparation
          )
            return;
          const [retained] = await tx
            .select({
              observation: original,
              firstOrder: firstOrderItemisationSql(
                sql`${finding.entityId}::uuid`,
              ),
            })
            .from(original)
            .where(
              and(
                eq(original.id, fix.observationId),
                eq(original.ledgerPartyId, finding.ledgerPartyId),
                eq(original.checksum, fix.source.checksum),
                eq(original.sourceKind, fix.source.kind),
                eq(original.sourceExternalKey, fix.source.externalKey),
                eq(original.orderKey, fix.orderKey),
              ),
            );
          if (
            !retained ||
            !(await sourceObservationOwnsPurchase(
              tx,
              retained.observation,
              parseEntityId("purchase", finding.entityId),
            ))
          )
            return;
          const { observation, firstOrder } = retained;
          const disposition = await recordedOrderDisposition(
            tx,
            observation,
            finding.entityId,
          );
          if (firstOrder) {
            if (
              disposition === "review" &&
              !findingHasExpired(finding.expiresAt)
            ) {
              await itemiseRecordedSourceOrder(
                tx,
                finding.id,
                fix,
                observation,
                finding.ledgerPartyId,
              );
            }
            return;
          }
          if (
            disposition !== "keep" &&
            (disposition !== "identity" ||
              !(await rememberedObservationIdentity(
                tx,
                observation.id,
                finding.entityId,
              )))
          )
            return;
          await keepRecordedImportReview(
            tx,
            row.id,
            finding.evidenceFingerprint,
            undefined,
            undefined,
            await observationFingerprint(observation, finding.entityId),
          );
        }),
      );
    } catch (error) {
      if (stopsPage(classifyWorkFailure(error))) throw error;
      reportServerError(error, {
        operation: "recorded-order-history.review-finding",
      });
    }
  }
  return rows.length === limit ? rows.at(-1)?.id : undefined;
}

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
    await enterWriteTransaction(tx, { lane: "money", mode: "member" });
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
    if (publication.created) {
      await scheduleMachineryPass(
        databaseForTransaction(tx),
        RECORDED_ORDER_HISTORY_PASS,
      );
    }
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
