import { suggestFieldKeys } from "@cubby/schemas/entity-fields";
import { generatedEntityListFields } from "@cubby/schemas/entity-list-fields";
import { shortcodeEntities } from "@cubby/schemas/entity-manifest";
import { fieldResolutionSchema } from "@cubby/schemas/field-resolution";
import { sql, type SQL } from "drizzle-orm";

import { redundantExpenseCategoriesSql } from "~/domains/expense/server/repo/expense-category-resolution";
import {
  financialTransactionEvidenceFieldResolutionsSql,
  purchaseEvidenceFieldResolutionsSql,
  vendorEvidenceFieldResolutionsSql,
} from "~/domains/purchase/server/repo/purchase-evidence-policy";
import type { Database } from "~/server/db";
import {
  inheritedFieldSql,
  inheritedOwnAssignmentSql,
} from "~/server/db/computed/effective-field";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";

const { mode } = fieldResolutionSchema.shape;
const explicitMode = sqlEnumConstant(mode, mode.enum.explicit);

// Only the inspector's explicit overrides qualify. An allocated value can
// match its fallback while a different, dormant override sits underneath.
function redundantItemization(
  table: "Vendor" | "Purchase" | "FinancialTransaction",
  resolution: SQL,
) {
  return sql`(SELECT count(*)::int FROM ${sql.identifier(table)} r
    WHERE ${notDeleted("r")} AND r."itemizationExpectation" IS NOT NULL
      AND EXISTS (SELECT 1 FROM jsonb_to_record(${resolution}->'itemizationExpectation') AS field(mode text, "value" jsonb, "fallbackValue" jsonb)
        WHERE field.mode = ${explicitMode} AND field."value" = field."fallbackValue"))`;
}

/** Missing keys have no measured fallback. They must not display as zero. */
export async function readDecisionRedundancy(db: Database) {
  const inherited = suggestFieldKeys.flatMap((key) => {
    const [name, field] = key.split(".");
    const entity = shortcodeEntities.find((candidate) => candidate === name);
    if (
      !entity ||
      !field ||
      !Object.hasOwn(generatedEntityListFields[entity].inherit, field)
    )
      return [];
    const own = inheritedOwnAssignmentSql(entity, field, "r");
    return [
      sql`(SELECT count(*)::int FROM ${SHORTCODE_TABLE[entity]} r
      WHERE ${notDeleted("r")} AND ${own.explicit} AND ${own.value} IS NOT NULL
        AND ${own.value} = ${inheritedFieldSql(entity, field, "r")}) AS ${sql.identifier(key)},`,
    ];
  });
  const { rows } = await repositoryQueries(db).execute<
    Record<string, number>
  >(sql`
    SELECT ${sql.join(inherited, sql` `)} ${redundantExpenseCategoriesSql()} AS "expense.spendingCategoryId",
      ${redundantItemization("Vendor", vendorEvidenceFieldResolutionsSql("r"))} AS "vendor.itemizationExpectation",
      ${redundantItemization("Purchase", purchaseEvidenceFieldResolutionsSql("r"))} AS "purchase.itemizationExpectation",
      ${redundantItemization("FinancialTransaction", financialTransactionEvidenceFieldResolutionsSql("r"))} AS "financialTransaction.itemizationExpectation"
  `);
  const [row] = rows;
  if (!row) throw new Error("Decision redundancy query returned no row");
  return row;
}
