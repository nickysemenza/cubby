import { type SQL, sql } from "drizzle-orm";

import { emailPurchaseAssociationsSql } from "~/domains/email/server/repo/email-sql";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { parseInput } from "~/server/errors/parse-input";
import { optionalTextList } from "~/server/generic/list/repo/declared-filters";
import { listPrepare } from "~/server/generic/list/repo/field-compiler";
import { resolveAllOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

/** The Emails a list's `emailId` filter names, resolved once per read. */
const requestedEmails = listPrepare(async (db, filters) => {
  const codes = parseInput(optionalTextList, filters.emailId) ?? [];
  return codes.length ? resolveAllOrThrow(db, "email", codes) : [];
});

/**
 * Each requested Email beside the live Expenses on the Purchases it is
 * associated with: accepted import sources and reviewed links (#2264).
 * Restricted to the requested Emails, so it never walks every mailbox.
 */
const emailPurchaseLinesSql = (emailIds: readonly string[], owner: SQL) =>
  emailIds.length
    ? sql`SELECT DISTINCT ${owner} AS "owner", "Email".id AS "email" FROM "Email"
      CROSS JOIN LATERAL (${emailPurchaseAssociationsSql()}) association
      JOIN "Expense" line ON line."purchaseId" = association."purchaseId" AND ${notDeleted("line")}
      WHERE "Email".id = ANY(${uuidArrayParam(emailIds)}) AND ${notDeleted("Email")}
        AND ${owner} IS NOT NULL`
    : sql`SELECT NULL::uuid AS "owner", NULL::uuid AS "email" WHERE false`;

/** Expense lines of an Email's Purchases: the Expense list's `emailId` scope. */
export const emailExpenseLinesRows = requestedEmails.rows((ids) =>
  emailPurchaseLinesSql(ids, sql`line.id`),
);

/** Products on those lines: the Product list's `emailId` scope. */
export const emailProductLinesRows = requestedEmails.rows((ids) =>
  emailPurchaseLinesSql(ids, sql`line."productId"`),
);
