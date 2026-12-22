import { eq, ne, sql, type SQL } from "drizzle-orm";

import { expense } from "~/server/db/schema";
import { decisionCurrentState } from "~/server/db/tables/field-provenance";

const productDecision = (subject: string, expenseId: SQL, held: SQL) => sql`
      EXISTS (SELECT FROM ${decisionCurrentState}
      WHERE ${decisionCurrentState.subject} = ${subject}::text || ':' || ${expenseId}::text
        AND ${eq(decisionCurrentState.channel, "assignment")}
        AND ${eq(decisionCurrentState.slot, "productId")}
        AND ${held})`;

/** Where undoing a repair Run's link leaves its hold. The line's own
 * decisions go back to what they were, so an itemization can be undone too. */
export const repairLineSubject = "repairLine";
const takenBack = (expenseId: SQL) =>
  productDecision(
    repairLineSubject,
    expenseId,
    eq(decisionCurrentState.kind, "none"),
  );
export const repairLinkTakenBack = sql<boolean>`${takenBack(sql`${expense.id}`)}`;

const cleared = (expenseId: SQL) =>
  productDecision(
    "expense",
    expenseId,
    sql`${eq(decisionCurrentState.actorKind, "member")}
        AND ${ne(decisionCurrentState.kind, "release")}`,
  );
/** Whether a member cleared this Expense's Product, and nothing since. */
export const memberClearedProductLink = sql<boolean>`${cleared(sql`${expense.id}`)}`;

/** Whether a member keeps this unlinked Expense from every automatic link:
 * they cleared its Product, or undid a repair Run's link. */
export const productLinkHeld = (expenseId: SQL) =>
  sql<boolean>`(${takenBack(expenseId)} OR ${cleared(expenseId)})`;

// A member who cleared a Product link keeps control until release. An
// existing link can still need a quantity, even when a member chose it.
export const memberHoldsProductLink = sql<boolean>`(${expense.productId} IS NULL AND ${productLinkHeld(sql`${expense.id}`)})`;
