import { entitySchema } from "@cubby/schemas/entity";
import { bindingBasis } from "@cubby/schemas/kernel/machinery";
import { kernelGapKind } from "@cubby/schemas/kernel/stage";
import { sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { minorToDollarsSql } from "~/server/db/computed/money";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import { financialAccount, financialTransaction } from "~/server/db/schema";

export const financialTransactionWorkFacts = () => ({
  amount: minorToDollarsSql(
    outer(financialTransaction.amount),
    "numeric",
  ).mapWith(Number),
  date: sql`coalesce(${outer(financialTransaction.postedDate)}, ${outer(financialTransaction.transactionDate)})`,
});
export const financialTransactionWorkOwners = (id: SQL) =>
  sql`ARRAY(SELECT account."ledgerPartyId" FROM "FinancialTransaction" transaction LEFT JOIN "FinancialAccount" account ON account.id = transaction."accountId" AND ${notDeleted(alias(financialAccount, "account"))} WHERE transaction.id = ${id} AND ${notDeleted(alias(financialTransaction, "transaction"))})`;

export const allocationCohort = "financialTransactionAllocationDefects";
export const transactionRefKeeperField = "transactionReferenceKeeper";
export const pricedOrderLinesWait =
  "priced order lines that conserve the accepted total";
export const missingPurchasePaperwork =
  "priced paperwork lines that explain the recorded Purchase total";

export const purchaseHasOrderOwner = (id: SQL) => sql<boolean>`EXISTS (
  SELECT FROM "RecordKey" owner
  WHERE owner."scopeKind" = 'purchaseEvent' AND owner.entity = ${entitySchema.enum.purchase}
    AND owner."entityId" = ${id} AND owner."mergedAt" IS NULL AND owner."rejectedAt" IS NULL
    AND (starts_with(owner."scopeKey", 'order:') OR EXISTS (
      SELECT FROM "EvidenceBinding" b WHERE b."factKind" = 'orderObservation'
        AND (b."eventKey" = owner."scopeKey" OR
          (b.basis = ${bindingBasis.enum.baseline} AND b."scopeKind" = 'purchaseEvent' AND b."scopeKey" = owner."scopeKey"))
    ))
)`;
export const livePurchasePaperworkWait = (
  kind: SQL,
  key: SQL,
  gap: SQL,
) => sql<boolean>`(
  ${kind} = 'purchaseEvent' AND starts_with(${key}, 'work:purchase:')
    AND (${gap})->>'kind' = ${kernelGapKind.enum.evidence} AND (${gap})->>'input' = ${missingPurchasePaperwork}
    AND NOT ${purchaseHasOrderOwner(sql`CASE WHEN pg_input_is_valid(split_part(${key}, ':', 3), 'uuid')
      THEN split_part(${key}, ':', 3)::uuid END`)}
)`;

export const settlementCohort = "purchaseFinancialSettlementMismatches";
export const duplicateSpendCohort = "duplicateSpendCandidates";
export const refCohort = "duplicateFinancialTransactionSourceRefs";

/** A reference group is visible only when each claimant's account is visible. */
export const financialClaimGroupVisible = (gap: SQL, party: SQL) => sql`(
  CASE WHEN starts_with(coalesce((${gap})->>'cohort', ''), 'accountAliasClaim:')
    THEN ${party} IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements_text((${gap})->'relatedSubjects') target(subject)
      WHERE NOT EXISTS (
        SELECT 1 FROM "FinancialAccount" account
        WHERE account.id = split_part(target.subject, ':', 2)::uuid
          AND ${notDeleted("account")} AND account."ledgerPartyId" = ${party}
      )
    )
  WHEN starts_with(coalesce((${gap})->>'cohort', ''), ${`${refCohort}:`}) THEN (${party} IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements_text((${gap})->'relatedSubjects') target(subject)
    WHERE NOT EXISTS (
      SELECT 1 FROM "FinancialTransaction" ft
      JOIN "FinancialAccount" account ON account.id = ft."accountId" AND ${notDeleted("account")}
      WHERE ft.id = split_part(target.subject, ':', 2)::uuid AND ${notDeleted("ft")}
        AND account."ledgerPartyId" = ${party}
    )
  )) ELSE true END
)`;
