import { eq, ne, sql } from "drizzle-orm";

import { expense } from "~/server/db/schema";
import { decisionCurrentState } from "~/server/db/tables/field-provenance";

// A member who cleared a Product link keeps control until release. An
// existing link can still need a quantity, even when a member chose it.
export const memberHoldsProductLink = sql`(${expense.productId} IS NULL AND EXISTS (
      SELECT FROM ${decisionCurrentState}
      WHERE ${decisionCurrentState.subject} = 'expense:' || ${expense.id}::text
        AND ${eq(decisionCurrentState.channel, "assignment")}
        AND ${eq(decisionCurrentState.slot, "productId")}
        AND ${eq(decisionCurrentState.actorKind, "member")}
        AND ${ne(decisionCurrentState.kind, "release")}
    ))`;
