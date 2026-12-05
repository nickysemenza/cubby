import { gapWorkClass, kernelGapKind } from "@cubby/schemas/kernel/stage";
import { workExecutor } from "@cubby/schemas/work-queue";
import { sql, type SQL } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import { openScopeWorkWhere } from "~/server/db/kernel-schema";
import { workExpenseOwners } from "~/server/domains/expense/repo/work-owners";
import { financialTransactionWorkOwners } from "~/server/domains/financial-transaction/repo/work-facts";
import {
  allocationCohort,
  duplicatePurchaseCohort,
  duplicateSpendCohort,
  settlementCohort,
} from "~/server/domains/financial-transaction/repo/work-facts";
import {
  workAcceptedOrderOwnersFor,
  workPurchaseOwners,
} from "~/server/domains/purchase/repo/work-owners";
import { workRecordFactsFor } from "~/server/domains/work/repo/record-facts";
import {
  selectWorkCandidates,
  type WorkSource,
} from "~/server/generic/work-queue/repo/work-source";

/** Select the published cohort before expanding its gaps and resolving owners. */
const moneyProblemSource = ({
  id,
  entity,
  reconciler,
  label,
}: {
  id: string;
  entity: "purchase" | "expense" | "financialTransaction";
  reconciler: "purchaseEvent" | "bankEvent";
  label: string;
}): WorkSource => {
  const dynamic = id === settlementCohort;
  return {
    id,
    entity,
    family: "reconciliation",
    executor: dynamic ? "dynamic" : "agent",
    executors: dynamic ? ["agent", "external"] : ["agent"],
    link: { kind: "record" },
    reasons: [{ key: id, label }],
    preserveReason: true,
    causeIdentity: { reconciler, gapKind: "decision" },
    ...(dynamic && {
      listCauses: async () => [
        { reconciler, gapKind: kernelGapKind.enum.decision },
        { reconciler, gapKind: kernelGapKind.enum.time },
      ],
    }),
    candidates: async (db, scope) => {
      if (scope.record && scope.record.entity !== entity) return null;
      const anchor = sql`split_part(state."scopeKey", ':', 3)::uuid`;
      const pairedPurchase = sql`split_part(gap.detail->'relatedSubjects'->>0, ':', 2)::uuid`;
      const facts = workRecordFactsFor(entity);
      const executor = dynamic
        ? sql`CASE WHEN gap.detail->>'kind' = ${kernelGapKind.enum.time} THEN ${workExecutor.enum.external}::text ELSE ${workExecutor.enum.agent}::text END`
        : sql`${workExecutor.enum.agent}::text`;
      const candidateName = `money_problem_${id}`;
      const candidateRows = sql.identifier(candidateName);
      const ownersName = `money_owners_${id}`;
      const prefix = `work:${entity}:`;
      const candidates = sql`SELECT e.id, e.shortcode, projected.detail,
        EXISTS (SELECT 1 FROM "ScopeDirty" dirty
          WHERE dirty."scopeKind" = state."scopeKind" AND dirty."scopeKey" = state."scopeKey"
            AND (dirty.reason <> 'time-gap' OR dirty."availableAt" <= statement_timestamp())) AS pending
        FROM "ScopeState" state
        CROSS JOIN LATERAL jsonb_array_elements(state.gaps) projected(detail)
        JOIN "Entity" e ON e.id = CASE WHEN starts_with(state."scopeKey", ${prefix}) THEN ${anchor} END
          AND e.kind = ${entity} AND ${notDeleted("e")} AND e."mergedIntoId" IS NULL
        WHERE state."scopeKind" = ${reconciler}
          AND ${openScopeWorkWhere(sql`state.gaps`, sql`state."mergedIntoKey"`)}
          AND state.gaps @> ${JSON.stringify([{ cohort: id }])}::jsonb
          AND projected.detail->>'cohort' = ${id}
          ${scope.record ? sql`AND e.shortcode = ${scope.record.id}` : sql``}`;
      const acceptedOwners =
        entity === "financialTransaction"
          ? []
          : [
              workAcceptedOrderOwnersFor(
                entity === "expense"
                  ? sql`SELECT split_part(detail->'relatedSubjects'->>0, ':', 2)::uuid FROM ${candidateRows}`
                  : sql`SELECT id FROM ${candidateRows}`,
                ownersName,
              ),
            ];
      const expenseOwners = workExpenseOwners(sql`gap.id`, ownersName);
      const visibleOwners =
        entity === "expense"
          ? sql`CASE WHEN cardinality(${expenseOwners}) > 0 THEN ${expenseOwners} ELSE ARRAY[NULL::uuid] END
          || ${workPurchaseOwners(pairedPurchase, ownersName)}`
          : entity === "purchase"
            ? workPurchaseOwners(sql`gap.id`, ownersName)
            : financialTransactionWorkOwners(sql`gap.id`);
      const query = (incomplete?: SQL<boolean>) =>
        selectWorkCandidates(
          db,
          {
            id,
            family: "reconciliation",
            executor: dynamic ? "dynamic" : "agent",
          },
          {
            entity,
            id: sql`gap.shortcode`,
            key: sql`${id} || ':' || gap.shortcode`,
            name: sql`gap.shortcode`,
            reason: sql`gap.detail->>'input'`,
            reasonKeys: [id],
            executor,
            owners: sql`authority.owners`,
            shared: false,
            amount: sql`(SELECT ${facts.amount} FROM ${sql.identifier(entity === "purchase" ? "Purchase" : entity === "expense" ? "Expense" : "FinancialTransaction")} WHERE id = gap.id)`,
            date: sql`(SELECT ${facts.date} FROM ${sql.identifier(entity === "purchase" ? "Purchase" : entity === "expense" ? "Expense" : "FinancialTransaction")} WHERE id = gap.id)`,
            cause: sql`jsonb_build_object('reconciler', ${reconciler}::text, 'gapKind', gap.detail->>'kind',
            'workClass', CASE WHEN (${executor}) = ${workExecutor.enum.external}::text THEN ${gapWorkClass.enum.evidence_wait}::text ELSE ${gapWorkClass.enum.agent_work}::text END,
            'holdKind', NULL, 'since', gap.detail->>'since')`,
          },
          incomplete,
        )
          .from(sql`${candidateRows} gap`)
          .crossJoinLateral(
            sql`(SELECT ${visibleOwners} AS owners OFFSET 0) authority`,
          )
          .where(
            scope.memberPartyId === undefined
              ? sql`true`
              : sql`cardinality(authority.owners) > 0
            AND NOT EXISTS (SELECT FROM unnest(authority.owners) owner WHERE owner IS DISTINCT FROM ${scope.memberPartyId}::uuid)`,
          );
      return {
        ctes: [{ name: candidateName, sql: candidates }, ...acceptedOwners],
        query: query(),
        queryWithMissingInputs: query(sql<boolean>`gap.pending`),
      };
    },
  };
};

export const moneyProblemWorkSources = (): WorkSource[] => [
  moneyProblemSource({
    id: settlementCohort,
    entity: "purchase",
    reconciler: "purchaseEvent",
    label: "Purchase financial settlement mismatch",
  }),
  moneyProblemSource({
    id: duplicateSpendCohort,
    entity: "expense",
    reconciler: "purchaseEvent",
    label: "Possible duplicate spend",
  }),
  moneyProblemSource({
    id: duplicatePurchaseCohort,
    entity: "purchase",
    reconciler: "purchaseEvent",
    label: "Possible duplicate purchase",
  }),
  moneyProblemSource({
    id: allocationCohort,
    entity: "financialTransaction",
    reconciler: "bankEvent",
    label: "Financial transaction allocation defect",
  }),
];
