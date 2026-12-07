import type { ActorContext } from "@cubby/schemas/context";
import { entitySchema } from "@cubby/schemas/entity";
import {
  parseEntityId,
  parseShortcodeFor,
  type RunId,
} from "@cubby/schemas/identifiers";
import {
  type CommitAcceptedSourceOrderReconciliationInput,
  importSourceKind,
  proposedImportFix,
  storedImportFix,
} from "@cubby/schemas/purchase-import";
import { and, eq, or, sql, type SQL } from "drizzle-orm";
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
  importSourceClaim,
  sourceOrderObservation,
} from "~/server/db/schema";
import { ImportSourceUnavailable } from "~/server/domains/purchase-import/repo/import-scope";
import {
  reconciliationFingerprint,
  sourceObservationOwnsPurchase,
} from "~/server/domains/purchase-import/repo/reconciliation-observations";
import { importedLineMatchesExpense } from "~/server/domains/purchase-money/policy/import-lines";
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
  reviseImportReview,
  answerImportReview,
} from "~/server/domains/run/repo/import-review-gaps";
import {
  importReviewHistory as runFinding,
  importReviewRows,
} from "~/server/domains/run/repo/import-review-read";
import {
  findingHasExpired,
  presentedReviewStatus,
} from "~/server/domains/run/repo/import-review-read";
import { reportServerError } from "~/server/errors/report-error";
import { enterWriteTransaction } from "~/server/kernel/gate";

import {
  HistoricalOriginalUnavailable,
  readHistoricalPreparation,
} from "./reconciliation-original-review";
import {
  historicalDiscrepancyFingerprint,
  loadSourceReconciliationState,
} from "./reconciliation-state";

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

const observationRivals = (target: SQL) => sql`
  SELECT p.id, p.shortcode,
    ${identityKey(stableObservationSource(sql`original`), target, sql`p.id`)} AS "pairKey"
  FROM (${matchingPurchases(sql`original."vendorId"`, sql`original.extraction#>>'{candidate,orderId}'`)}) p
  WHERE p.id <> ${target}
`;

export const unresolvedRivals = (target: SQL) => sql`
  SELECT jsonb_agg(p.id ORDER BY p.id) AS ids,
    jsonb_agg(jsonb_build_object('id', p.id, 'code', p.shortcode, 'pairKey', p."pairKey") ORDER BY p.id) AS choices
  FROM (${observationRivals(target)}) p
  WHERE NOT EXISTS (${rememberedIdentity(sql`p."pairKey"`, sql`original."ledgerPartyId"`)})
  HAVING count(*) > 0
`;

async function rememberedObservationIdentity(
  tx: DrizzleTransaction,
  observationId: string,
  purchaseId: string,
) {
  const target = sql`${purchaseId}::uuid`;
  const { rows: remembered } = await tx.execute<{ slot: string }>(sql`
        SELECT stored.slot FROM "SourceOrderObservation" original
        CROSS JOIN LATERAL (${observationRivals(target)}) rival
        CROSS JOIN LATERAL (${rememberedIdentity(sql`rival."pairKey"`, sql`original."ledgerPartyId"`)}) stored
        WHERE original.id = ${observationId}
          AND NOT EXISTS (${unresolvedRivals(target)})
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
    SELECT review.id, target.shortcode, original.id AS observation,
      review."evidenceFingerprint" AS fingerprint, rival.choices, basis.identity,
      ${firstOrderItemisationSql(sql`target.id`)} AS "firstOrder",
      to_char(review."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS since,
      concat('order:vendor:', original."vendorId", ':', ${normalizedOrderIdSql(sql`original.extraction#>>'{candidate,orderId}'`)}) AS scope
    FROM ${reviewRows}
    JOIN "SourceOrderObservation" original
      ON original.id = CASE WHEN pg_input_is_valid(review."proposedFix"->>'observationId', ${"uuid"})
        THEN (review."proposedFix"->>'observationId')::uuid END
      AND original."ledgerPartyId" = review."ledgerPartyId"
      AND original.checksum = review."proposedFix"#>>'{source,checksum}'
    JOIN "Purchase" target ON target.id = review."entityId" AND ${notDeleted("target")}
    CROSS JOIN LATERAL (${unresolvedRivals(sql`target.id`)}) rival
    CROSS JOIN LATERAL (SELECT ${identityKey(stableObservationSource(sql`original`), sql`target.id`, sql`rival.ids`)} AS identity) basis
    WHERE review.active AND review."ledgerPartyId" = ${partyId}::uuid
      AND review."entityKind" = ${entitySchema.enum.purchase}
      AND review."proposedFix"->>'kind' = 'reconcile_source_order'
      AND (review."expiresAt" IS NULL OR review."expiresAt" > now() AT TIME ZONE 'UTC')
    ORDER BY review."createdAt", review.id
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
  const { decide } = await import("~/server/kernel/api");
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
              const { itemiseRecordedSourceOrder } =
                await import("~/server/domains/purchase-import/repo/reconciliation");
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
      const { classifyWorkFailure, stopsPage } =
        await import("~/server/kernel/failure");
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
      const { scheduleMachineryPass } = await import("~/server/kernel/api");
      const { recordedOrderHistoryPass } =
        await import("~/server/workflows/purchase-discovery-pass");
      await scheduleMachineryPass(
        databaseForTransaction(tx),
        recordedOrderHistoryPass,
      );
    }
    return publication;
  });
}

export async function publishHistoricalDiscrepancy(
  db: Database,
  sourceOrderId: string,
  preparation: NonNullable<
    CommitAcceptedSourceOrderReconciliationInput["reviewedPreparation"]
  >,
  actor: ActorContext,
) {
  return withTransaction(db, async (tx) => {
    await enterWriteTransaction(tx, { lane: "money", mode: "member" });
    const authority = await lockHistoricalSettlement(tx, sourceOrderId, actor);
    if (!authority) return null;
    await refreshPurchaseReviews(tx, authority.id, authority.purchaseId, actor);
    return filePreparation(tx, sourceOrderId, preparation, actor);
  });
}

export async function lockHistoricalSettlement(
  tx: DrizzleTransaction,
  sourceOrderId: string,
  actor: ActorContext,
) {
  const [authority] = await tx
    .select({ id: ledgerParty.id, purchaseId: importSourceOrder.purchaseId })
    .from(importSourceOrder)
    .innerJoin(
      importSourceClaim,
      eq(importSourceClaim.id, importSourceOrder.sourceClaimId),
    )
    .innerJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, importSourceClaim.ledgerPartyId),
        eq(ledgerParty.userId, actor.userId),
        notDeleted(ledgerParty),
      ),
    )
    .where(eq(importSourceOrder.id, sourceOrderId));
  if (!authority) return null;
  await lockPartySettlement(tx, authority.id);
  return authority;
}

type ReviewPreparation = NonNullable<
  CommitAcceptedSourceOrderReconciliationInput["reviewedPreparation"]
>;
async function filePreparation(
  tx: DrizzleTransaction,
  sourceOrderId: string,
  preparation: ReviewPreparation,
  actor: ActorContext,
) {
  const original = await readHistoricalPreparation(
    tx,
    sourceOrderId,
    preparation,
    actor,
  );
  const owner = parseEntityId(
    "ledgerParty",
    original.family.root.ledgerPartyId,
  );
  const fix = {
    kind: "reconcile_source_order" as const,
    purchaseId: original.target.id,
    source: original.source,
    orderKey: original.association.orderKey,
    acceptedChecksum: original.association.checksum,
    proposedExtraction: original.extraction,
    retainedPreparation: {
      ...preparation,
      sourceOrderId,
      evidenceFingerprint: original.order.evidenceFingerprint,
    },
    reviewedFingerprint: original.order.evidenceFingerprint,
  };
  const state = await loadSourceReconciliationState(
    tx,
    fix,
    owner,
    undefined,
    false,
    actor,
  );
  const available = state.expenses.filter(
    (row) => row.lineBasis === "item_line" && row.economicRole === "vendor",
  );
  const missing = original.extraction.candidate.lines.some((line) => {
    const index = available.findIndex((row) =>
      importedLineMatchesExpense(
        {
          title: row.name,
          amount: row.cost,
          lineKind: row.lineKind,
          productQuantity: row.productQuantity,
        },
        line,
        "USD",
      ),
    );
    if (index < 0) return true;
    available.splice(index, 1);
    return false;
  });
  if (!missing) return null;
  const fingerprint = await historicalDiscrepancyFingerprint(state);
  fix.retainedPreparation.evidenceFingerprint = fingerprint;
  fix.reviewedFingerprint = fingerprint;
  const finding = await publishImportReview(tx, {
    runId: original.order.runId,
    ledgerPartyId: owner,
    entityKind: "purchase",
    entityId: original.target.id,
    kind: "source_financial_changed",
    summary: "Review printed order lines against the recorded Expenses.",
    evidenceFingerprint: fingerprint,
    proposedFix: proposedImportFix.parse(fix),
  });
  if (finding.open && !finding.created) {
    const [row] = await tx
      .select({ fix: runFinding.proposedFix })
      .from(runFinding)
      .where(eq(runFinding.id, finding.id));
    const stored = storedImportFix.parse(row?.fix);
    if (
      stored?.kind === "reconcile_source_order" &&
      stored.retainedPreparation
    ) {
      const references = [
        stored.retainedPreparation,
        ...(stored.otherPreparations ?? []),
      ];
      if (
        !references.some(
          (ref) =>
            ref.sourceOrderId === sourceOrderId &&
            ref.run === preparation.run &&
            ref.stableOrderId === preparation.stableOrderId,
        )
      )
        await reviseImportReview(tx, finding.id, {
          proposedFix: {
            ...stored,
            otherPreparations: [
              ...(stored.otherPreparations ?? []),
              {
                sourceOrderId,
                run: preparation.run,
                stableOrderId: preparation.stableOrderId,
              },
            ],
          },
        });
    }
  }
  return {
    purchaseId: parseShortcodeFor("purchase", original.target.shortcode),
    alreadyApplied: !finding.open,
    findingId: finding.id,
  };
}

/** Re-evaluate each distinct retained source for this Purchase under the owner's settlement lock. */
export async function refreshPurchaseReviews(
  tx: DrizzleTransaction,
  owner: typeof ledgerParty.$inferSelect.id,
  purchaseId: string | null,
  actor: ActorContext,
) {
  if (!purchaseId) return;
  const rows = await tx
    .select({
      id: runFinding.id,
      fix: runFinding.proposedFix,
      status: runFinding.status,
    })
    .from(runFinding)
    .where(
      and(
        eq(runFinding.ledgerPartyId, owner),
        eq(runFinding.entityKind, "purchase"),
        eq(runFinding.entityId, purchaseId),
        or(
          eq(presentedReviewStatus(runFinding), "open"),
          eq(runFinding.status, "rejected"),
        ),
        sql`${runFinding.proposedFix}->'retainedPreparation' IS NOT NULL`,
      ),
    )
    .orderBy(runFinding.id);
  for (const row of rows) {
    const fix = storedImportFix.parse(row.fix);
    if (fix?.kind !== "reconcile_source_order" || !fix.retainedPreparation)
      continue;
    let currentSource = false;
    for (const ref of [
      fix.retainedPreparation,
      ...(fix.otherPreparations ?? []),
    ]) {
      try {
        const current = await filePreparation(
          tx,
          ref.sourceOrderId,
          ref,
          actor,
        );
        if (!current) continue;
        if (current.findingId !== row.id || currentSource) continue;
        currentSource = true;
        if (ref !== fix.retainedPreparation && row.status === "pending") {
          const original = await readHistoricalPreparation(
            tx,
            ref.sourceOrderId,
            ref,
            actor,
          );
          await reviseImportReview(tx, row.id, {
            proposedFix: {
              ...fix,
              source: original.source,
              orderKey: original.association.orderKey,
              acceptedChecksum: original.association.checksum,
              proposedExtraction: original.extraction,
              retainedPreparation: {
                ...ref,
                evidenceFingerprint: fix.reviewedFingerprint,
              },
              otherPreparations: [
                fix.retainedPreparation,
                ...(fix.otherPreparations ?? []).filter(
                  (other) => other !== ref,
                ),
              ],
            },
          });
        }
      } catch (error) {
        if (
          !(
            error instanceof HistoricalOriginalUnavailable ||
            error instanceof ImportSourceUnavailable
          )
        )
          throw error;
      }
    }
    if (currentSource || row.status !== "pending") continue;
    await answerImportReview(tx, row.id, {
      verdict: "dismissed",
      intent: "history",
      actorUserId: null,
      authority: "automatic",
      status: "superseded",
    });
  }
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
