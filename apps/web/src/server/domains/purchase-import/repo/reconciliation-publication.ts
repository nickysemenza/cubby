import type { ActorContext } from "@cubby/schemas/context";
import { entitySchema } from "@cubby/schemas/entity";
import {
  parseEntityId,
  parseShortcodeFor,
  type RunId,
} from "@cubby/schemas/identifiers";
import { mailEvent } from "@cubby/schemas/mailbox-research";
import {
  type CommitAcceptedSourceOrderReconciliationInput,
  importSourceKind,
  proposedImportFix,
  storedImportFix,
} from "@cubby/schemas/purchase-import";
import { and, eq, or, sql, type SQL } from "drizzle-orm";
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
  purchase,
  importSourceOrder,
  importSourceClaim,
  sourceOrderObservation,
} from "~/server/db/schema";
import { importedLineMatchesExpense } from "~/server/domains/purchase-import/policy/import-lines";
import { reviewedOrderPurchaseField } from "~/server/domains/purchase-import/policy/payment-keys";
import { ImportSourceUnavailable } from "~/server/domains/purchase-import/repo/import-scope";
import {
  matchingOrderIdSql,
  normalizedOrderIdSql,
} from "~/server/domains/purchase-import/repo/order-identity-sql";
import {
  reconciliationFingerprint,
  sourceObservationOwnsPurchase,
} from "~/server/domains/purchase-import/repo/reconciliation-observations";
import {
  lockImportSourceClaimFamily,
  readImportSourceClaimFamily,
  readSourceFamilyOrder,
} from "~/server/domains/purchase-import/repo/source-claim-family";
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
import { presentedReviewStatus } from "~/server/domains/run/repo/import-review-read";
import { enterWriteTransaction } from "~/server/kernel/gate";

import {
  HistoricalOriginalUnavailable,
  readHistoricalPreparation,
} from "./reconciliation-original-review";
import {
  historicalDiscrepancyFingerprint,
  loadSourceReconciliationState,
  lockFindingSettlement,
} from "./reconciliation-state";
import { lockPartySettlement } from "./settlement-lock";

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

async function identityFindings(db: Database, partyId: string) {
  const { rows } = await getDb(db).execute<{
    id: string;
    target: string;
    other: string;
    shortcode: string;
    observation: string;
    fingerprint: string;
    since: string;
    otherCode: string;
    scope: string;
  }>(sql`
    SELECT review.id, review."entityId" AS target, other.id AS other,
      target.shortcode, original.id AS observation,
      review."evidenceFingerprint" AS fingerprint,
      to_char(review."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS since,
      other.shortcode AS "otherCode",
      concat('order:vendor:', original."vendorId", ':', ${normalizedOrderIdSql(sql`original.extraction#>>'{candidate,orderId}'`)}) AS scope
    FROM ${reviewRows}
    JOIN "SourceOrderObservation" original
      ON original.id = CASE WHEN pg_input_is_valid(review."proposedFix"->>'observationId', ${"uuid"})
        THEN (review."proposedFix"->>'observationId')::uuid END
      AND original."ledgerPartyId" = review."ledgerPartyId"
      AND original.checksum = review."proposedFix"#>>'{source,checksum}'
    JOIN "Purchase" target ON target.id = review."entityId" AND ${notDeleted("target")}
    JOIN LATERAL (
      SELECT (array_agg(p.id))[1] AS id, min(p.shortcode) AS shortcode
      FROM (${matchingPurchases(sql`original."vendorId"`, sql`original.extraction#>>'{candidate,orderId}'`)}) p
      HAVING count(*) = 1
    ) other ON other.id <> target.id
    WHERE review.active AND review."ledgerPartyId" = ${partyId}::uuid
      AND review."entityKind" = ${entitySchema.enum.purchase}
      AND review."proposedFix"->>'kind' = 'reconcile_source_order'
      AND target."createdAt" < original."createdAt"
      AND (review."expiresAt" IS NULL OR review."expiresAt" > now() AT TIME ZONE 'UTC')
      AND coalesce(original.extraction#>>'{candidate,sourceEvent}', '') NOT IN (${mailEvent.enum.refunded}, ${mailEvent.enum.cancelled})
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
    const key = [row.target, row.other].sort().join(":");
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
        firstGap: `Which Purchase does this order Email belong to? The order number points to ${row.otherCode}.`,
        since: row.since,
        reconciler: "importReview",
        gapKind: "decision" as const,
        workClass: "member_hold" as const,
        holdKind: "identity_ambiguity" as const,
        actions: [
          {
            ...action,
            label: "This Email’s order is that Purchase",
            value: {
              kind: "use_order_key",
              purchase: row.otherCode,
              fingerprint: row.fingerprint,
            },
          },
          {
            ...action,
            label: "Keep as recorded",
            value: {
              kind: "keep_recorded",
              purchase: row.otherCode,
              fingerprint: row.fingerprint,
            },
          },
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
    if (
      !selected ||
      selected.otherCode !== choice.purchase ||
      selected.fingerprint !== choice.fingerprint
    )
      throw new Error(
        "The retained order question changed. Refresh before answering.",
      );
    const group = rows.filter(
      (row) =>
        (row.target === selected.target && row.other === selected.other) ||
        (row.target === selected.other && row.other === selected.target),
    );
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
              value: row.other,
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
        );
      else
        await answerImportReview(tx, row.id, {
          verdict: "dismissed",
          intent: "history",
          actorUserId: actor.userId,
          status: "superseded",
        });
    }
    return { decisions };
  });
}

export async function keepRecordedOrderReviewPage(
  db: Database,
  after?: string,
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
    await withTransaction(db, async (tx) => {
      await enterWriteTransaction(tx, { lane: "money", mode: "background" });
      await lockPartySettlement(tx, parseEntityId("ledgerParty", row.partyId));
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
        fix.retainedPreparation
      )
        return;
      const [observation] = await tx
        .select()
        .from(sourceOrderObservation)
        .where(
          and(
            eq(sourceOrderObservation.id, fix.observationId),
            eq(sourceOrderObservation.ledgerPartyId, finding.ledgerPartyId),
            eq(sourceOrderObservation.checksum, fix.source.checksum),
          ),
        );
      if (
        !observation ||
        (await observationFingerprint(observation, finding.entityId)) !==
          finding.evidenceFingerprint ||
        (await recordedOrderDisposition(tx, observation, finding.entityId)) !==
          "keep"
      )
        return;
      await keepRecordedImportReview(tx, row.id, finding.evidenceFingerprint);
    });
  }
  return rows.length === limit ? rows.at(-1)?.id : undefined;
}

async function recordedOrderDisposition(
  tx: DrizzleTransaction,
  observation: Observation,
  id: string,
) {
  if (isAdjustment(observation)) return "review";
  const [target] = await tx
    .select({ createdAt: purchase.createdAt })
    .from(purchase)
    .where(
      and(eq(purchase.id, parseEntityId("purchase", id)), notDeleted(purchase)),
    )
    .for("share");
  if (!target || target.createdAt >= observation.createdAt) return "review";
  const { rows } = await tx.execute<{ id: string }>(
    matchingPurchases(
      sql`${observation.vendorId}::uuid`,
      sql`${observation.extraction.candidate?.orderId ?? null}::text`,
    ),
  );
  return rows.length === 0 || (rows.length === 1 && rows[0]?.id === id)
    ? "keep"
    : "identity";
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
    return publishImportReview(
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

export async function refreshHistoricalFinding(
  db: Database,
  id: string,
  actor: ActorContext,
) {
  return withTransaction(db, async (tx) => {
    await lockFindingSettlement(tx, id, actor);
    const [row] = await tx
      .select({
        owner: runFinding.ledgerPartyId,
        purchase: runFinding.entityId,
        fix: runFinding.proposedFix,
      })
      .from(runFinding)
      .where(eq(runFinding.id, id));
    const fix = storedImportFix.parse(row?.fix);
    if (
      !row ||
      fix?.kind !== "reconcile_source_order" ||
      !fix.retainedPreparation
    )
      throw new Error("Historical order review unavailable.");
    await refreshPurchaseReviews(tx, row.owner, row.purchase, actor);
    return { refreshed: true };
  });
}
