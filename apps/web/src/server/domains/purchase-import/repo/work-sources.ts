import { entitySchema } from "@cubby/schemas/entity";
import { workExecutor } from "@cubby/schemas/work-queue";
import { and, sql, type SQL } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import { entityIdentity } from "~/server/db/schema";
import {
  workAcceptedOrderOwners,
  workPurchaseOwners,
} from "~/server/domains/purchase/repo/work-owners";
import {
  importReviewRows,
  openImportReviewSql,
} from "~/server/domains/run/repo/import-review-read";
import { workRecordFacts } from "~/server/domains/work/repo/record-facts";
import {
  selectWorkCandidates,
  type WorkSource,
} from "~/server/generic/work-queue/repo/work-source";

import {
  firstOrderItemisationSql,
  unresolvedRivals,
} from "./reconciliation-publication";

const review = importReviewRows("review");
const workLabel = {
  "order-source-review": "Review retained order evidence",
  "reported-evidence":
    "Waiting for an itemized order or receipt from the original source",
  "import-review-original":
    "Waiting for the retained original for the order review",
  "import-receiving": "Wait for receipt of remaining product lines",
  "import-review-authority": "Wait for current source and payment ownership",
};
/** The writer rechecks this source and its current checksum before applying the review. */
const retainedOrderReviewAvailable = (fix: SQL) => sql`(
  EXISTS (
    SELECT FROM "SourceOrderObservation" obs
    WHERE obs.id = CASE WHEN pg_input_is_valid((${fix})->>'observationId', ${"uuid"})
      THEN ((${fix})->>'observationId')::uuid END
      AND obs.checksum=(${fix})#>>'{source,checksum}'
      AND obs."orderKey"=(${fix})->>'orderKey'
  )
  OR EXISTS (
    SELECT FROM "ImportSourceOrder" accepted
    WHERE accepted.id = CASE WHEN pg_input_is_valid((${fix})#>>'{retainedPreparation,sourceOrderId}', ${"uuid"})
      THEN ((${fix})#>>'{retainedPreparation,sourceOrderId}')::uuid END
  )
)`;

const compatibleIdentity = sql`NOT EXISTS (
  SELECT FROM "SourceOrderObservation" original
  WHERE original.id = CASE WHEN pg_input_is_valid(review."proposedFix"->>'observationId', ${"uuid"})
    THEN (review."proposedFix"->>'observationId')::uuid END
    AND original."ledgerPartyId" = review."ledgerPartyId"
    AND original.checksum = review."proposedFix"#>>'{source,checksum}'
    AND EXISTS (${unresolvedRivals(sql`review."entityId"`)})
)`;

const firstOrderPolicyWait = sql`EXISTS (
  SELECT FROM "SourceOrderObservation" original
  JOIN "Purchase" p ON p.id = review."entityId" AND ${notDeleted("p")}
  WHERE original.id = CASE WHEN pg_input_is_valid(review."proposedFix"->>'observationId', ${"uuid"})
    THEN (review."proposedFix"->>'observationId')::uuid END
    AND original."ledgerPartyId" = review."ledgerPartyId"
    AND original.checksum = review."proposedFix"#>>'{source,checksum}'
    AND original."sourceExternalKey" = review."proposedFix"#>>'{source,externalKey}'
    AND ${firstOrderItemisationSql(sql`p.id`)}
)`;

export const recordedPurchaseItemisationWait = (userId: string) => sql`
  SELECT min(review."createdAt") AS at,
    concat('Waiting for a member decision on itemising recorded Purchases from order Emails (', count(*), ' findings)') AS reason
  FROM ${review}
  JOIN "LedgerParty" party ON party.id = review."ledgerPartyId"
    AND party."userId" = ${userId} AND ${notDeleted("party")}
  WHERE ${openImportReviewSql(review)} AND review."entityKind" = ${entitySchema.enum.purchase}
    AND review."proposedFix"->>'kind' = 'reconcile_source_order' AND ${firstOrderPolicyWait} AND ${compatibleIdentity}
  HAVING count(*) > 0
`;

/** Import reports retain the evidence. Current Purchase, stock and ownership decide the gap. */
function purchaseEvidenceSource(id: keyof typeof workLabel): WorkSource {
  const sourceOrder = id === "order-source-review";
  const receiving = id === "import-receiving";
  const authorityWait = id === "import-review-authority";
  const proof = retainedOrderReviewAvailable(sql`review."proposedFix"`);
  const typedOrder = sql`review."proposedFix"->>'kind' = 'reconcile_source_order'`;
  const wait = !sourceOrder;
  const executor = wait ? workExecutor.enum.external : workExecutor.enum.human;
  const source: WorkSource = {
    id,
    actions: sourceOrder
      ? [
          {
            id: "review-order-lines",
            label: "Review order lines",
            scope: "item",
            target: "guided-flow",
          },
        ]
      : [],
    family: "reconciliation",
    executor,
    preserveReason: true,
    entity: null,
    link: { kind: "record" },
    reasons: [
      {
        key: id,
        label: workLabel[id],
      },
    ],
    candidates: async (db, scope) => ({
      relationKey: source.id,
      ctes: [workAcceptedOrderOwners],
      query: selectWorkCandidates(db, source, {
        entity: sql`identity.kind`,
        id: sql`identity.shortcode`,
        name: wait ? sql`${workLabel[id]}` : sql`review.summary`,
        key: sql`'import-evidence:' || review.id::text`,
        executor,
        reasonKeys: [source.id],
        reason: wait ? workLabel[id] : sql`review.summary`,
        owners: sql`ARRAY[review."ledgerPartyId"]`,
        exclusiveOwner: sql`review."ledgerPartyId"`,
        ...workRecordFacts(sql`identity.kind`, sql`review."entityId"`),
      })
        .from(review)
        .innerJoin(
          sql`LATERAL (
            SELECT cardinality(authority.owners) > 0
              AND NOT EXISTS (SELECT FROM unnest(authority.owners) owner WHERE owner IS DISTINCT FROM review."ledgerPartyId") AS proven
            FROM (SELECT ${workPurchaseOwners(sql`review."entityId"`)} AS owners OFFSET 0) authority
          ) authority`,
          sql`true`,
        )
        .innerJoin(
          sql`${entityIdentity} identity`,
          sql`identity.id = review."entityId" AND identity.kind = ${entitySchema.enum.purchase}
            AND ${notDeleted("identity")}`,
        )
        .where(
          and(
            openImportReviewSql(review),
            sql`review."entityKind" = ${entitySchema.enum.purchase}`,
            receiving
              ? sql`review.kind = ${"arrived"}`
              : sourceOrder
                ? and(
                    typedOrder,
                    proof,
                    compatibleIdentity,
                    sql`NOT ${firstOrderPolicyWait}`,
                    sql`authority.proven`,
                  )
                : authorityWait
                  ? and(
                      typedOrder,
                      compatibleIdentity,
                      sql`NOT authority.proven AND NOT ${firstOrderPolicyWait}`,
                    )
                  : id === "import-review-original"
                    ? and(typedOrder, sql`authority.proven AND NOT ${proof}`)
                    : sql`review.kind IN (${"receipt_required"}, ${"missing_line"})
                        AND review."proposedFix"->>'kind' IS DISTINCT FROM 'reconcile_source_order'
                        AND authority.proven`,
            scope.record
              ? sql`identity.kind = ${scope.record.entity} AND identity.shortcode = ${scope.record.id}`
              : undefined,
          ),
        ),
    }),
  };
  return source;
}
export const reportedWorkSources = [
  purchaseEvidenceSource("reported-evidence"),
  purchaseEvidenceSource("order-source-review"),
  purchaseEvidenceSource("import-review-original"),
  purchaseEvidenceSource("import-receiving"),
  purchaseEvidenceSource("import-review-authority"),
];
