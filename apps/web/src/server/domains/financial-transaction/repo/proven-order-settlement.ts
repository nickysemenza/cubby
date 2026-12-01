import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import {
  financialTransactionKind,
  financialTransactionProviderStatus,
  financialTransactionStatus,
} from "@cubby/schemas/financial-transaction-fields";
import { bindingBasis } from "@cubby/schemas/kernel/machinery";
import {
  decisionChannel,
  decisionKind,
  kernelStage,
} from "@cubby/schemas/kernel/stage";
import { sourceOccurrenceReviewState } from "@cubby/schemas/source-occurrence-fields";
import { sourceTransactionRecordDisposition } from "@cubby/schemas/source-transaction-record-fields";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { POSTING_WINDOW_DAYS } from "~/server/domains/financial-transaction/policy/settlement-window";
import type { DriftPolicy } from "~/server/kernel/api";

import { purchaseMoneyFacts } from "./purchase-money-facts";

const settlement = z.object({
  transactionId: z.uuid(),
  purchaseId: z.uuid(),
  amountMinor: z.bigint().positive(),
  confirmsMerchant: z.literal(true),
});

/** A current Order may settle one whole bank charge against recorded lines. */
export const provenOrderSettlement: NonNullable<
  DriftPolicy["provesInsert"]
> = async (tx, scope, row, inserted) => {
  if (
    scope.kind !== "purchaseEvent" ||
    row.table !== "FinancialTransactionAllocation"
  )
    return null;
  const checked = settlement.safeParse(row.values);
  if (!checked.success) return null;
  const { transactionId, purchaseId, amountMinor } = checked.data;
  const q = repositoryQueries(tx);
  const proof = await q.execute<{
    charge: string;
    occurrence: string;
    statement: string;
    order: string;
    payment: string;
  }>(sql`
    SELECT to_jsonb(charge)::text AS charge, source.id::text AS occurrence,
      statement.id::text AS statement,
      original.id::text AS "order", payment.id::text AS payment
    FROM "FinancialTransaction" charge
    JOIN "FinancialAccount" account ON account.id = charge."accountId"
      AND ${notDeleted("account")}
    JOIN "Purchase" purchase ON purchase.id = ${purchaseId}::uuid
      AND ${notDeleted("purchase")}
    JOIN "Vendor" merchant ON merchant.id = purchase."vendorId"
      AND ${notDeleted("merchant")}
    JOIN "PurchasePaymentEvidence" payment ON payment."purchaseId" = purchase.id
      AND payment."amountMinor" = charge."amountMinor"
    JOIN "EvidenceBinding" paid ON paid."factKind" = 'retainedPayment'
      AND paid."factId" = payment.id::text AND paid.basis = ${bindingBasis.enum.proven}
      AND paid."eventKey" = 'bank:' || charge.id::text
      AND paid."scopeKind" = 'purchaseEvent' AND paid."scopeKey" LIKE 'payment:%'
    JOIN "ScopeState" state ON state."scopeKind" = paid."scopeKind"
      AND state."scopeKey" = paid."scopeKey" AND state.stage = ${kernelStage.enum.done}
    JOIN "SourceOrderObservation" original ON original."sourceClaimId" = payment."sourceClaimId"
      AND original."purchaseId" = purchase.id AND original."vendorId" = purchase."vendorId"
      AND (payment."orderObservationId" IS NULL OR payment."orderObservationId" = original.id)
    JOIN "EvidenceBinding" ordered ON ordered."factKind" = 'orderObservation'
      AND ordered."factId" = original.id::text AND ordered.basis = ${bindingBasis.enum.proven}
      AND ordered."eventKey" = ${scope.key} AND ordered."scopeKind" = paid."scopeKind"
      AND ordered."scopeKey" = paid."scopeKey"
    JOIN LATERAL (
      SELECT occurrence.id FROM "SourceOccurrence" occurrence
      WHERE occurrence."acceptedTransactionId" = charge.id
      UNION
      SELECT occurrence.id FROM "RecordKey" k JOIN "SourceOccurrence" occurrence
        ON occurrence.id = CASE WHEN pg_input_is_valid(k."scopeKey", ${"uuid"}) THEN k."scopeKey"::uuid END
      WHERE k."scopeKind" = 'bankEvent' AND k.entity = ${"financialTransaction"}
        AND k."entityId" = charge.id AND k."rejectedAt" IS NULL AND k."mergedAt" IS NULL
    ) ownership ON true
    JOIN "SourceOccurrence" source ON source.id = ownership.id
    JOIN "SourceTransactionRecord" statement ON statement.id = source."currentObservationId"
      AND statement."occurrenceId" = source.id AND ${notDeleted("statement")}
      AND statement.source = source.source
      AND statement."providerStatus" = ${financialTransactionProviderStatus.enum.posted}
      AND statement."providerAmountMinor" = -charge."amountMinor"
      AND statement."statementDate" IN (charge."transactionDate", charge."postedDate")
    CROSS JOIN LATERAL (
      SELECT CASE WHEN day ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
        AND pg_input_is_valid(day, ${"date"}) THEN day::date END AS ordered
      FROM (SELECT left(original.extraction->'candidate'->>'orderedAt', 10) AS day) input
    ) placed
    CROSS JOIN LATERAL (
      SELECT lower(regexp_replace(btrim(coalesce(charge.merchant, charge."rawDescription", '')),
        '[[:space:]]+', ' ', 'g')) AS name
    ) bank_merchant
    WHERE charge.id = ${transactionId}::uuid AND charge.status = ${financialTransactionStatus.enum.posted}
      AND charge.kind = ${financialTransactionKind.enum.purchase} AND ${notDeleted("charge")}
      AND charge."ledgerTransferId" IS NULL AND charge."amountMinor" = ${amountMinor}
      AND account."ledgerPartyId" = coalesce((SELECT vendor_account."ledgerPartyId"
        FROM (SELECT d.kind, d.value FROM "Decision" d
          WHERE d.channel = ${decisionChannel.enum.assignment}
            AND d.subject = 'purchaseEvent:' || ${scope.key} AND d.slot = 'vendorAccountId'
          ORDER BY d.at DESC, d.id DESC LIMIT 1) choice
        JOIN "VendorAccount" vendor_account ON vendor_account.id::text = lower(choice.value #>> '{}')
          AND ${notDeleted("vendor_account")}
        WHERE choice.kind = ${decisionKind.enum.set}), original."ledgerPartyId")
      AND bank_merchant.name <> ''
      AND EXISTS (SELECT 1 FROM unnest(array_prepend(merchant.name, merchant.aliases)) alias
        WHERE lower(regexp_replace(btrim(alias), '[[:space:]]+', ' ', 'g')) = bank_merchant.name)
      AND NOT EXISTS (SELECT 1 FROM "Vendor" other
        CROSS JOIN LATERAL unnest(array_prepend(other.name, other.aliases)) alias
        WHERE other.id <> merchant.id AND ${notDeleted("other")}
          AND lower(regexp_replace(btrim(alias), '[[:space:]]+', ' ', 'g')) = bank_merchant.name)
      AND ${notDeleted("source")} AND source."withdrawnAt" IS NULL
      AND source."supersededByOccurrenceId" IS NULL AND source."replacementObservationId" IS NULL
      AND source.disposition = ${sourceTransactionRecordDisposition.enum.open} AND source."reviewState" = ${sourceOccurrenceReviewState.enum.ready}
      AND (source."accountId" = account.id OR (source."accountId" IS NULL AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(account."sourceAliases") alias
        WHERE alias->>'source' = statement.source
          AND (alias->>'externalAccountId' = statement."providerAccountId"
            OR (lower(regexp_replace(btrim(normalize(alias->>'alias')), '[[:space:]]+', ' ', 'g')) =
                lower(regexp_replace(btrim(normalize(statement."accountDescriptor")), '[[:space:]]+', ' ', 'g'))
              AND (statement."providerAccountId" IS NULL OR alias->>'externalAccountId' IS NULL
                OR alias->>'externalAccountId' = statement."providerAccountId"))))))
      AND NOT EXISTS (SELECT 1 FROM "FinancialAccount" other
        CROSS JOIN LATERAL jsonb_array_elements(other."sourceAliases") alias
        WHERE other.id <> account.id AND ${notDeleted("other")} AND alias->>'source' = statement.source
          AND (alias->>'externalAccountId' = statement."providerAccountId"
            OR lower(regexp_replace(btrim(normalize(alias->>'alias')), '[[:space:]]+', ' ', 'g')) =
               lower(regexp_replace(btrim(normalize(statement."accountDescriptor")), '[[:space:]]+', ' ', 'g'))))
      AND (source."acceptedTransactionId" IS NULL OR source."acceptedTransactionId" = charge.id)
      AND placed.ordered IS NOT NULL
      AND abs(placed.ordered - statement."statementDate") <= ${POSTING_WINDOW_DAYS}::int
      AND NOT EXISTS (SELECT 1 FROM "FinancialTransaction" rival
        WHERE rival.id <> charge.id AND ${notDeleted("rival")}
          AND rival."amountMinor" = charge."amountMinor" AND rival.kind IN (${financialTransactionKind.enum.purchase}, ${financialTransactionKind.enum.fee})
          AND rival.status IN (${financialTransactionStatus.enum.observed}, ${financialTransactionStatus.enum.pending}, ${financialTransactionStatus.enum.posted})
          AND coalesce(rival."transactionDate", rival."postedDate") BETWEEN
            least(placed.ordered, statement."statementDate") - ${POSTING_WINDOW_DAYS}::int
            AND greatest(placed.ordered, statement."statementDate") + ${POSTING_WINDOW_DAYS}::int)
      AND (purchase.id::text = ordered."eventKey" OR EXISTS (
        SELECT 1 FROM "RecordKey" k WHERE k."scopeKind" = 'purchaseEvent'
        AND k."scopeKey" = ordered."eventKey" AND k.entity = ${"purchase"}
        AND k."entityId" = purchase.id AND k."rejectedAt" IS NULL AND k."mergedAt" IS NULL))
      AND CASE WHEN jsonb_typeof(original.extraction->'candidate'->'payments'
          ->payment."evidenceIndex"->'amount') = ${"number"}
        THEN round((original.extraction->'candidate'->'payments'
          ->payment."evidenceIndex"->>'amount')::numeric * 100) = payment."amountMinor"
        ELSE false END
      AND NOT EXISTS (SELECT 1 FROM "SourceOrderObservation" newer
        WHERE newer."ledgerPartyId" IS NOT DISTINCT FROM original."ledgerPartyId"
        AND newer."orderKey" = original."orderKey"
        AND (newer."createdAt", newer.id) > (original."createdAt", original.id))
      AND NOT EXISTS (SELECT 1 FROM "ScopeDirty" d
        WHERE (d."scopeKind", d."scopeKey") = (paid."scopeKind", paid."scopeKey"))
      AND NOT EXISTS (SELECT 1 FROM "Drift" d
        WHERE (d."scopeKind", d."scopeKey") = (paid."scopeKind", paid."scopeKey"))
      AND NOT EXISTS (SELECT 1 FROM "EvidenceBinding" rival
        WHERE rival."factKind" = paid."factKind"
        AND ((rival."factId" <> paid."factId" AND rival."eventKey" = paid."eventKey")
          OR (rival."factId" = paid."factId" AND rival."eventKey" <> paid."eventKey")))
      AND NOT EXISTS (SELECT 1 FROM "EvidenceBinding" rival
        WHERE rival."factKind" = ordered."factKind" AND rival."factId" = ordered."factId"
        AND rival."eventKey" <> ordered."eventKey")
      AND NOT EXISTS (SELECT 1 FROM (
        SELECT DISTINCT ON (choice.subject, choice.channel, choice.slot) choice.kind
        FROM "Decision" choice
        WHERE choice.subject = 'purchaseEvent:' || charge.id::text
          OR (choice.channel = ${decisionChannel.enum.identity}
            AND 'financialTransaction:' || charge.id::text IN (choice.subject, choice.other))
        ORDER BY choice.subject, choice.channel, choice.slot, choice.at DESC, choice.id DESC
      ) current WHERE current.kind <> ${decisionKind.enum.release})
      AND (SELECT sum(line."costMinor") FROM "Expense" line
        WHERE line."purchaseId" = purchase.id AND ${notDeleted("line")}
        AND line."economicRole" = ${expenseEconomicRoleSchema.enum.vendor}) = charge."amountMinor"
      AND NOT EXISTS (SELECT 1 FROM "Expense" line
        WHERE line."purchaseId" = purchase.id AND ${notDeleted("line")}
        AND (line."costMinor" IS NULL OR line."economicRole" IS DISTINCT FROM ${expenseEconomicRoleSchema.enum.vendor}))
      AND NOT EXISTS (SELECT 1 FROM "FinancialTransactionAllocation" other
        WHERE (other."transactionId" = charge.id OR other."purchaseId" = purchase.id)
        AND ${notDeleted("other")} AND other.id <> ${row.id}::uuid)
      -- includes-deleted: a member-deleted allocation must never be recreated
      AND NOT EXISTS (SELECT 1 FROM "FinancialTransactionAllocation" removed
        WHERE removed."transactionId" = charge.id AND removed."purchaseId" = purchase.id
        AND removed."deletedAt" IS NOT NULL)
      AND EXISTS (SELECT 1 FROM "FinancialTransactionAllocation" actual
        WHERE actual.id = ${row.id}::uuid AND ${notDeleted("actual")}
        AND actual."transactionId" = charge.id AND actual."purchaseId" = purchase.id
        AND actual."amountMinor" = charge."amountMinor" AND actual."confirmsMerchant") = ${inserted}
    LIMIT 2`);
  if (proof.rows.length !== 1) return null;
  return {
    proof: proof.rows[0]!,
    spending: await purchaseMoneyFacts(tx, [row], row.id),
  };
};
