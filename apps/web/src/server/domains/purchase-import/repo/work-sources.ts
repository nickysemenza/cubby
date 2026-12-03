import { entitySchema } from "@cubby/schemas/entity";
import { workExecutor } from "@cubby/schemas/work-queue";
import { and, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { notDeleted } from "~/server/db/helpers/predicates";
import { email, entityIdentity } from "~/server/db/schema";
import {
  workExpenseSourceOwners,
  workExpenseOwners,
} from "~/server/domains/expense/repo/work-owners";
import { matchingOrderIdSql } from "~/server/domains/purchase-import/repo/order-identity-sql";
import { obsoleteExecutionFindingSql } from "~/server/domains/purchase-import/repo/run-retirement";
import {
  workAcceptedOrderOwners,
  workPurchaseOwners,
} from "~/server/domains/purchase/repo/work-owners";
import { activeFindingSql } from "~/server/domains/run/repo/finding-expiry";
import { importReviewRows } from "~/server/domains/run/repo/import-review-read";
import { workRunReviewOwners } from "~/server/domains/run/repo/work-owners";
import { workRecordFacts } from "~/server/domains/work/repo/record-facts";
import {
  selectWorkCandidates,
  type WorkSource,
} from "~/server/generic/work-queue/repo/work-source";

const finding = importReviewRows("finding");
const workLabel = {
  "order-source-review": "Review retained order evidence",
  "reported-evidence":
    "Waiting for an itemized order or receipt from the original source",
  "import-review-original":
    "Waiting for the retained original for the order review",
  "import-receiving": "Wait for receipt of remaining product lines",
  "import-review-authority": "Wait for current source and payment ownership",
};
const findingSources = sql`CASE WHEN finding."proposedFix"->>'kind' = ${"relink_product"}
    THEN CASE WHEN finding."entityKind" = ${entitySchema.enum.expense}
      AND finding."proposedFix"->>'expenseId' = finding."entityId"::text
      THEN ${workExpenseSourceOwners(sql`finding."entityId"`)}
      ELSE ARRAY[NULL::uuid] END
    ELSE CASE finding."entityKind"
    WHEN ${entitySchema.enum.purchase} THEN ${workPurchaseOwners(sql`finding."entityId"`)}
    WHEN ${entitySchema.enum.expense} THEN ${workExpenseOwners(sql`finding."entityId"`)}
    WHEN ${entitySchema.enum.email} THEN ARRAY(SELECT e."ledgerPartyId" FROM "Email" e WHERE e.id = finding."entityId" AND ${notDeleted(alias(email, "e"))})
    WHEN ${entitySchema.enum.run} THEN ${workRunReviewOwners(sql`finding."runId"`)}
    ELSE ARRAY[finding."ledgerPartyId"] END END`;

/** The writer rechecks this source and its current checksum before applying the review. */
const retainedOrderReviewAvailable = (fix: SQL) => sql`(
  EXISTS (
    SELECT FROM "SourceOrderObservation" obs
    WHERE obs.id = CASE WHEN pg_input_is_valid((${fix})->>'observationId', ${"uuid"})
      THEN ((${fix})->>'observationId')::uuid END
      AND obs.checksum=(${fix})#>>'{source,checksum}'
  )
  OR EXISTS (
    SELECT FROM "ImportSourceOrder" accepted
    WHERE accepted.id = CASE WHEN pg_input_is_valid((${fix})#>>'{retainedPreparation,sourceOrderId}', ${"uuid"})
      THEN ((${fix})#>>'{retainedPreparation,sourceOrderId}')::uuid END
  )
)`;

const compatibleIdentity = sql`NOT EXISTS (
    SELECT FROM "SourceOrderObservation" original
    JOIN "Purchase" rival ON rival."vendorId" = original."vendorId"
      AND rival.id <> finding."entityId" AND ${notDeleted("rival")}
      AND ${matchingOrderIdSql(sql`rival."orderId"`, sql`original.extraction#>>'{candidate,orderId}'`)}
    WHERE original.id = CASE WHEN pg_input_is_valid(finding."proposedFix"->>'observationId', ${"uuid"})
      THEN (finding."proposedFix"->>'observationId')::uuid END
      AND original."ledgerPartyId" = finding."ledgerPartyId"
      AND original.checksum = finding."proposedFix"#>>'{source,checksum}'
  )`;

/** A first-order Email awaits itemisation policy even when it prints a rival key. */
export const firstOrderItemisationSql = (target: SQL) => sql`(
  (original."emailId" IS NOT NULL OR original."sourceKind" = ${"mail_message"})
  AND coalesce(original.extraction#>>'{candidate,sourceEvent}', '') NOT IN (${"refunded"}, ${"cancelled"})
  AND NOT (
    EXISTS (SELECT FROM jsonb_array_elements(original.extraction#>'{candidate,lines}') item
      WHERE item->>'lineKind' = ${"other_adjustment"})
    AND NOT EXISTS (SELECT FROM jsonb_array_elements(original.extraction#>'{candidate,lines}') item
      WHERE item->>'lineKind' = ${"principal"})
  )
  AND NOT EXISTS (SELECT FROM "ImportSourceOrder" accepted WHERE accepted."purchaseId" = ${target})
  AND NOT EXISTS (
    SELECT FROM "Expense" line WHERE line."purchaseId" = ${target}
      AND line."lineBasis" = ${"item_line"} AND ${notDeleted("line")}
  )
)`;

const firstOrderPolicyWait = sql`EXISTS (
  SELECT FROM "SourceOrderObservation" original
  JOIN "Purchase" p ON p.id = finding."entityId" AND ${notDeleted("p")}
  WHERE original.id = CASE WHEN pg_input_is_valid(finding."proposedFix"->>'observationId', ${"uuid"})
    THEN (finding."proposedFix"->>'observationId')::uuid END
    AND original."ledgerPartyId" = finding."ledgerPartyId"
    AND original.checksum = finding."proposedFix"#>>'{source,checksum}'
    AND original."sourceExternalKey" = finding."proposedFix"#>>'{source,externalKey}'
    AND ${firstOrderItemisationSql(sql`p.id`)}
)`;

export const recordedPurchaseItemisationWait = (userId: string) => sql`
  SELECT min(finding."createdAt") AS at,
    concat('Waiting for a member decision on itemising recorded Purchases from order Emails (', count(*), ' findings)') AS reason
  FROM ${finding}
  JOIN "LedgerParty" party ON party.id = finding."ledgerPartyId"
    AND party."userId" = ${userId} AND ${notDeleted("party")}
  WHERE ${activeFindingSql("finding")} AND finding."entityKind" = ${entitySchema.enum.purchase}
    AND finding."proposedFix"->>'kind' = 'reconcile_source_order' AND ${firstOrderPolicyWait}
  HAVING count(*) > 0
`;

/** Raw findings stay on their source. Work exposes the owned writer or its missing input. */
function observationSource(id: keyof typeof workLabel): WorkSource {
  const sourceOrder = id === "order-source-review";
  const receiving = id === "import-receiving";
  const authorityWait = id === "import-review-authority";
  const proof = retainedOrderReviewAvailable(sql`finding."proposedFix"`);
  const typedOrder = sql`finding."entityKind" = ${entitySchema.enum.purchase} AND finding."proposedFix"->>'kind' = 'reconcile_source_order'`;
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
        name: wait ? sql`${workLabel[id]}` : sql`finding.summary`,
        key: sql`'import-evidence:' || finding.id::text`,
        executor,
        reasonKeys: [source.id],
        reason: wait ? workLabel[id] : sql`finding.summary`,
        owners: sql`ARRAY[finding."ledgerPartyId"]`,
        exclusiveOwner: sql`finding."ledgerPartyId"`,
        ...workRecordFacts(sql`identity.kind`, sql`finding."entityId"`),
      })
        .from(finding)
        .innerJoin(
          sql`LATERAL (
            SELECT cardinality(authority.owners) > 0
              AND NOT EXISTS (SELECT FROM unnest(authority.owners) owner WHERE owner IS DISTINCT FROM finding."ledgerPartyId") AS proven
            FROM (SELECT ${findingSources} AS owners OFFSET 0) authority
          ) authority`,
          sql`true`,
        )
        .innerJoin(
          sql`LATERAL (
            SELECT e.id, e.kind, e.shortcode FROM ${entityIdentity} e
            WHERE (
              (e.id = finding."entityId" AND e.kind = finding."entityKind")
              OR (e.id = finding."runId" AND e.kind = ${entitySchema.enum.run})
              OR (e.id = finding."ledgerPartyId" AND e.kind = ${entitySchema.enum.ledgerParty})
            ) AND ${notDeleted("e")}
            ORDER BY CASE WHEN e.id = finding."entityId" THEN 0 WHEN e.id = finding."runId" THEN 1 ELSE 2 END
            LIMIT 1
          ) identity`,
          sql`true`,
        )
        .where(
          and(
            activeFindingSql("finding"),
            receiving
              ? sql`finding.kind = ${"arrived"}`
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
                      sql`NOT authority.proven AND NOT ${firstOrderPolicyWait}`,
                    )
                  : id === "import-review-original"
                    ? and(typedOrder, sql`authority.proven AND NOT ${proof}`)
                    : sql`finding."entityKind" = ${entitySchema.enum.purchase} AND finding.kind IN (${"receipt_required"}, ${"missing_line"})
                        AND finding."proposedFix"->>'kind' IS DISTINCT FROM 'reconcile_source_order'
                        AND authority.proven`,
            sql`NOT ${obsoleteExecutionFindingSql("finding")}`,
            sql`NOT (finding."entityKind" = ${entitySchema.enum.run} AND finding.kind = ${"unresolved_targets"})`,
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
  observationSource("reported-evidence"),
  observationSource("order-source-review"),
  observationSource("import-review-original"),
  observationSource("import-receiving"),
  observationSource("import-review-authority"),
];
