import { sql } from "drizzle-orm";

import { memberClearedProductLink } from "~/domains/expense/server/repo/product-link-hold";
import { browserOrderLocator } from "~/server/db/browser-companion-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { expense, purchase } from "~/server/db/schema";
import { needsYouQuestion } from "~/server/db/tables/needs-you";

import { captureProductExpectedSql } from "./product-link-policy";
import { memberOwnsPurchase } from "./purchase-scope";

/**
 * Whether a repair question's ask is still unsettled, while its member still
 * owns the purchase. False for a question that has closed by itself or for
 * any non-repair question.
 */
export const openRepairAsk = () => sql<boolean>`EXISTS (
  SELECT 1
  FROM ${purchase}
  LEFT JOIN ${expense} ON ${expense.id}::text = ${needsYouQuestion.metadata}->'repairAsk'->${"item"}->>'id'
    AND ${expense.purchaseId} = ${purchase.id} AND ${notDeleted("Expense")}
  WHERE (${needsYouQuestion.metadata} ? 'repairAsk')
    AND ${purchase.id} = ${needsYouQuestion.primaryEntityId}
    AND ${notDeleted("Purchase")}
    AND ${memberOwnsPurchase({ ledgerPartyId: sql`${needsYouQuestion.memberPartyId}` })}
    AND CASE WHEN (${needsYouQuestion.metadata}->'repairAsk') ? ${"item"} THEN ${expense.id} IS NOT NULL
      AND ${expense.productId} IS NULL
      AND ${captureProductExpectedSql(memberClearedProductLink)}
    ELSE ${purchase.orderId} IS NOT DISTINCT FROM ${needsYouQuestion.metadata}->'repairAsk'->'order'->>'had'
      AND (${purchase.orderId} IS NULL OR NOT EXISTS (
        SELECT FROM ${browserOrderLocator}
        WHERE ${browserOrderLocator.ledgerPartyId} = ${needsYouQuestion.memberPartyId}
          AND ${browserOrderLocator.purchaseId} = ${purchase.id}
          AND ${browserOrderLocator.detailUrl} = ${needsYouQuestion.metadata}->'repairAsk'->'order'->>'url'
          AND ${browserOrderLocator.verifiedAt} IS NOT NULL))
      AND NOT EXISTS (
        SELECT FROM ${browserOrderLocator}
        WHERE ${browserOrderLocator.ledgerPartyId} = ${needsYouQuestion.memberPartyId}
          AND ${browserOrderLocator.vendorId} = ${purchase.vendorId}
          AND ${browserOrderLocator.orderKey} = ${needsYouQuestion.metadata}->'repairAsk'->'order'->>'orderKey'
          AND ${browserOrderLocator.detailUrl} <> ${needsYouQuestion.metadata}->'repairAsk'->'order'->>'url'
          AND ${browserOrderLocator.detailUrl} IS DISTINCT FROM ${needsYouQuestion.metadata}->'repairAsk'->'order'->>'saved')
    END
)`;
