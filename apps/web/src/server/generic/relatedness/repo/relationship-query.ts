import { entitySchema } from "@cubby/schemas/entity";
import { decisionChannel } from "@cubby/schemas/field-provenance";
import { imageProcessingJobState } from "@cubby/schemas/image-processing";
import { relationshipQueryDefinition } from "@cubby/schemas/relationship-query-definitions";
import { and, sql, type SQL } from "drizzle-orm";
import { alias, QueryBuilder } from "drizzle-orm/pg-core";

import {
  emailFinancialAssociationsForEmailSql,
  emailFinancialAssociationsForTargetSql,
} from "~/domains/email/server/repo/email-decision-sql";
import {
  purchaseAssociatedEmailsSql,
  emailPurchaseAssociationsSql,
} from "~/domains/email/server/repo/email-sql";
import { purchaseRowSql } from "~/domains/financial-transaction/server/repo/settlement-conflicts";
import { latestImageExecutionReceipt } from "~/domains/image-processing/server/repo/execution-receipts";
import { inventoryAcquisitionPurchaseIdSql } from "~/domains/inventory/server/repo/ownership";
import {
  purchasePurchaserSetSql,
  purchasePurchasersSql,
} from "~/domains/purchase/server/repo/purchase-purchaser";
import {
  sourceObservationFactsForRecords,
  sourceObservationPopulationFacts,
} from "~/domains/transaction-import/server/repo/source-observation-state";
import { liveProductAndLocation } from "~/server/db/computed/inventory-placement";
import {
  sourceTransactionSettlementsForRecords,
  sourceTransactionSettlementsForTransactions,
} from "~/server/db/computed/source-transaction-settlement-sql";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  deviceInstall as deviceInstallTable,
  inventoryEntry as inventoryTable,
  purchase as purchaseTable,
} from "~/server/db/retained-tables";
import { sqlEnumConstant } from "~/server/db/sql-enum";

const livePurchases = new QueryBuilder()
  .select({ id: purchaseTable.id, vendorId: purchaseTable.vendorId })
  .from(purchaseTable)
  .where(notDeleted(purchaseTable));

/** Email-rooted acceptance reads scope the canonical policy before joining candidates. */
const emailAssociatedPurchases = (source: SQL): SQL => sql`
  SELECT association."purchaseId" FROM LATERAL (SELECT ${source}.*) "Email"
  CROSS JOIN LATERAL (${emailPurchaseAssociationsSql()}) association`;

const emailAssociatedVendors = (source: SQL): SQL => sql`
  SELECT original."vendorId" AS id FROM "OrderMail" original
    WHERE original.id = ${source}."orderMailId"
      AND original."ledgerPartyId" = ${source}."ledgerPartyId"
  UNION
  SELECT purchase."vendorId" AS id FROM (${emailAssociatedPurchases(source)}) association
    JOIN (${livePurchases}) purchase ON purchase.id = association."purchaseId"`;

/** Scope expensive association policies to candidates in either traversal direction. */
export function relationshipQueryTargets(
  key: string,
  sourceRow: SQL,
  outgoing: boolean,
): SQL {
  const query = relationshipQueryDefinition(key);
  const sourceId = sql`${sourceRow}.id`;
  if (query.kind === "imageLeaseDevice") {
    const job = outgoing ? sourceRow : sql`candidate`;
    const receipt = latestImageExecutionReceipt(
      sql`${job}.id`,
      sql`${job}."attemptId"::text`,
    );
    const liveInstall = notDeleted(alias(deviceInstallTable, "di"));
    return outgoing
      ? sql`SELECT candidate.*
          FROM "Device" candidate
          JOIN "DeviceInstall" di
            ON di."deviceId" = candidate.id
            AND ${liveInstall}
          CROSS JOIN LATERAL (SELECT * FROM ${receipt}) attempt
          WHERE ${job}.state = ${imageProcessingJobState.enum.pending}
            AND ${job}."leaseUntil" IS NOT NULL
            AND attempt.executor->>'deviceId' = di."installationId"`
      : sql`SELECT candidate.*
          FROM "ImageProcessingJob" candidate
          CROSS JOIN LATERAL (SELECT * FROM ${receipt}) attempt
          JOIN "DeviceInstall" di
            ON di."installationId" = attempt.executor->>'deviceId'
            AND ${liveInstall}
          WHERE ${job}.state = ${imageProcessingJobState.enum.pending}
            AND ${job}."leaseUntil" IS NOT NULL
            AND di."deviceId" = ${sourceId}`;
  }
  if (query.kind === "mealSourceMeals") {
    return outgoing
      ? sql`SELECT DISTINCT candidate.*
          FROM "MealRecipePortion" mrp
          JOIN "MealRecipe" mr
            ON mr.id = mrp."mealRecipeId"
           AND ${notDeleted("mr")}
          JOIN "Meal" candidate
            ON candidate.id = mr."mealId"
          WHERE mrp."mealId" = ${sourceId}
            AND ${notDeleted("mrp")}
            AND candidate.id <> ${sourceId}`
      : sql`SELECT DISTINCT candidate.*
          FROM "MealRecipe" mr
          JOIN "MealRecipePortion" mrp
            ON mrp."mealRecipeId" = mr.id
           AND ${notDeleted("mrp")}
          JOIN "Meal" candidate
            ON candidate.id = mrp."mealId"
          WHERE mr."mealId" = ${sourceId}
            AND ${notDeleted("mr")}
            AND candidate.id <> ${sourceId}`;
  }
  if (query.kind === "memberPurchases") {
    return outgoing
      ? sql`SELECT candidate.* FROM (${purchasePurchaserSetSql}) purchaser
          JOIN "Purchase" candidate ON candidate.id = purchaser.id
          WHERE purchaser.value = ${sourceRow}.shortcode`
      : sql`SELECT candidate.*
          FROM (${purchasePurchasersSql(purchaseRowSql(sourceRow))}) purchaser
          JOIN "LedgerParty" candidate ON candidate.shortcode = purchaser.value`;
  }
  if (query.kind === "acquiredInventory") {
    // The Inventory list's own acquisition rule, so its count and rows agree.
    const acquired = new QueryBuilder()
      .select({
        id: inventoryTable.id,
        purchaseId: inventoryAcquisitionPurchaseIdSql().as("purchaseId"),
      })
      .from(inventoryTable)
      .where(
        and(
          notDeleted(inventoryTable),
          liveProductAndLocation(),
          outgoing ? undefined : sql`${inventoryTable.id} = ${sourceId}`,
        ),
      );
    return outgoing
      ? sql`SELECT candidate.* FROM (${acquired}) acquired
          JOIN "InventoryEntry" candidate ON candidate.id = acquired.id
          WHERE acquired."purchaseId" = ${sourceId}`
      : sql`SELECT candidate.* FROM (${acquired}) acquired
          JOIN "Purchase" candidate ON candidate.id = acquired."purchaseId"`;
  }
  if (query.kind === "transactionSourceRecords") {
    const accepted = outgoing
      ? sourceTransactionSettlementsForTransactions(sql`SELECT ${sourceId}`)
      : sourceTransactionSettlementsForRecords(sql`SELECT ${sourceId}`);
    return sql`SELECT candidate.* FROM (${accepted}) accepted
      JOIN ${outgoing ? sql`"SourceTransactionRecord"` : sql`"FinancialTransaction"`} candidate
        ON candidate.id = accepted.${sql.identifier(outgoing ? "record" : "transaction")}`;
  }
  if (
    query.kind === "sourceObservationAccount" ||
    query.kind === "sourceObservationWithdrawal" ||
    query.kind === "sourceObservationSuccessor"
  ) {
    if (!outgoing && query.kind === "sourceObservationWithdrawal") {
      return sql`SELECT candidate.*
        FROM "SourceTransactionRecord" o
        JOIN "SourceTransactionRecord" candidate ON candidate."eventId" = o.id
        WHERE o.id = o."eventId" AND o."withdrawalImportId" = ${sourceId}`;
    }
    if (!outgoing && query.kind === "sourceObservationAccount") {
      const accountKind = sqlEnumConstant(
        entitySchema,
        entitySchema.enum.financialAccount,
      );
      const assignmentChannel = sqlEnumConstant(
        decisionChannel,
        decisionChannel.enum.assignment,
      );
      return sql`WITH target_refs AS MATERIALIZED (
          SELECT id::text AS ref FROM "Entity"
          WHERE kind = ${accountKind}
            AND (id = ${sourceId} OR "mergedIntoId" = ${sourceId})
          UNION
          SELECT shortcode AS ref FROM "Entity"
          WHERE kind = ${accountKind}
            AND (id = ${sourceId} OR "mergedIntoId" = ${sourceId})
        ),
        latest_account_decisions AS MATERIALIZED (
          SELECT DISTINCT ON (d.subject)
            substring(d.subject FROM 6)::uuid AS "eventId",
            d.value #>> '{}' AS val
          FROM "Decision" d
          WHERE d.subject LIKE 'bank:%'
            AND d.channel = ${assignmentChannel}
            AND d.slot = 'accountId'
            AND pg_input_is_valid(substring(d.subject FROM 6), ${"uuid"})
          ORDER BY d.subject, d.at DESC, d.id DESC
        ),
        matching_occurrences AS (
          SELECT o.id
          FROM "SourceTransactionRecord" o
          LEFT JOIN latest_account_decisions d ON d."eventId" = o.id
          WHERE o.id = o."eventId" AND o."accountId" = ${sourceId} AND d."eventId" IS NULL
          UNION
          SELECT d."eventId" AS id
          FROM latest_account_decisions d
          JOIN target_refs tr ON tr.ref = d.val OR tr.ref = upper(btrim(d.val))
        )
        SELECT candidate.*
        FROM matching_occurrences m
        JOIN "SourceTransactionRecord" candidate ON candidate."eventId" = m.id`;
    }
    const field = sql.identifier(
      query.kind === "sourceObservationAccount"
        ? "accountId"
        : query.kind === "sourceObservationWithdrawal"
          ? "withdrawalImportId"
          : "supersededByRowId",
    );
    const target = sql.identifier(
      outgoing
        ? query.kind === "sourceObservationAccount"
          ? "FinancialAccount"
          : query.kind === "sourceObservationWithdrawal"
            ? "TransactionImport"
            : "SourceTransactionRecord"
        : "SourceTransactionRecord",
    );
    const observations = outgoing
      ? sourceObservationFactsForRecords(sql`SELECT ${sourceId}`)
      : sourceObservationPopulationFacts;
    return sql`SELECT candidate.* FROM ${observations} observation
      JOIN ${target} candidate
        ON candidate.id = ${outgoing ? sql`observation.${field}` : sql`observation.id`}
      ${outgoing ? sql`` : sql`WHERE observation.${field} = ${sourceId}`}`;
  }
  if (query.kind === "purchaseEmails") {
    return outgoing
      ? sql`SELECT candidate.* FROM (${purchaseAssociatedEmailsSql(sourceId)}) associated
          JOIN "Email" candidate ON candidate."id" = associated."id"`
      : sql`SELECT candidate.* FROM (${emailAssociatedPurchases(sourceRow)}) associated
          JOIN "Purchase" candidate ON candidate."id" = associated."purchaseId"`;
  }
  if (
    query.kind === "reviewedEmailTransactions" ||
    query.kind === "reviewedEmailAccounts"
  ) {
    const transaction = query.kind === "reviewedEmailTransactions";
    const field = sql.identifier(transaction ? "transactionId" : "accountId");
    const target = sql.identifier(
      outgoing
        ? transaction
          ? "FinancialTransaction"
          : "FinancialAccount"
        : "Email",
    );
    const ids = outgoing
      ? sql`SELECT DISTINCT evidence.${field} AS id
          FROM ${emailFinancialAssociationsForEmailSql(sourceId)} evidence`
      : sql`SELECT DISTINCT evidence."emailId" AS id
          FROM ${emailFinancialAssociationsForTargetSql(transaction ? "transactionId" : "accountId", sourceId)} evidence`;
    return sql`SELECT candidate.* FROM (${ids}) associated
      JOIN ${target} candidate USING (id)`;
  }
  if (query.kind !== "vendorEmails" && query.kind !== "vendorAccountEmails") {
    const unhandled: never = query;
    throw new Error(
      `No relationship query implementation for ${key}: ${String(unhandled)}`,
    );
  }
  const account = query.kind === "vendorAccountEmails";
  if (!outgoing) {
    return account
      ? sql`SELECT candidate.* FROM (${emailAssociatedVendors(sourceRow)}) associated
          JOIN "VendorAccount" candidate ON candidate."vendorId" = associated.id
            AND candidate."ledgerPartyId" = ${sourceRow}."ledgerPartyId"`
      : sql`SELECT candidate.* FROM (${emailAssociatedVendors(sourceRow)}) associated
          JOIN "Vendor" candidate ON candidate.id = associated.id`;
  }
  const vendor = sql`${sourceRow}.${sql.identifier(account ? "vendorId" : "id")}`;
  return sql`SELECT candidate.* FROM (
      SELECT related.id FROM (${livePurchases}) purchase
        CROSS JOIN LATERAL (${purchaseAssociatedEmailsSql(sql`purchase.id`)}) related
        WHERE purchase."vendorId" = ${vendor}
      UNION
      SELECT sender.id FROM "Email" sender
        JOIN "OrderMail" original ON original.id = sender."orderMailId"
          AND original."ledgerPartyId" = sender."ledgerPartyId"
        WHERE original."vendorId" = ${vendor}
    ) associated JOIN "Email" candidate ON candidate.id = associated.id
    ${account ? sql`WHERE candidate."ledgerPartyId" = ${sourceRow}."ledgerPartyId"` : sql``}`;
}
