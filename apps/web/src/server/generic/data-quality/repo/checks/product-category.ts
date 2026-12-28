import { and, sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { productCategory } from "~/server/db/retained-tables";
import { loadProductCategoryQualityCheckHooks } from "~/server/entity-kernel/plugins";
import { entityDisplayImagePresenceSql } from "~/server/entity-kernel/repo/entity-display-image";
import { filled, not, present } from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const PRODUCT_CATEGORY_QUALITY_RULES_VERSION = 3;

const productCategoryId = sql`"ProductCategory"."id"`;

export const productCategoryChecks = defineStoredEntityChecks({
  entity: "productCategory",
  table: productCategory,
  rulesVersion: PRODUCT_CATEGORY_QUALITY_RULES_VERSION,
  load: loadProductCategoryQualityRecords,
  facts: {
    groupOnly: "only a group",
    spendingMappingState: "spending category",
  },
  checks: {
    productcategory_display_image: { pass: { hasDisplayImage: true } },
    category_description: { pass: { description: filled } },
    category_feature: { when: { parentId: null }, pass: { feature: present } },
    category_spending_category: {
      when: { groupOnly: false },
      pass: { spendingMappingState: not("unmapped") },
    },
  },
});

async function loadProductCategoryQualityRecords(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) {
  if (!ids.length) return [];
  const { categoryMappingSql } = await loadProductCategoryQualityCheckHooks();
  return unwrapDb(db)
    .select({
      id: productCategory.id,
      shortcode: productCategory.shortcode,
      description: productCategory.description,
      groupOnly: productCategory.groupOnly,
      parentId: productCategory.parentId,
      feature: productCategory.feature,
      spendingMappingState: sql<string>`(${categoryMappingSql(
        productCategoryId,
      )} ->> 'state')`,
      hasDisplayImage: sql<boolean>`${await entityDisplayImagePresenceSql(
        "productCategory",
        productCategoryId,
      )}`,
    })
    .from(productCategory)
    .where(
      and(
        notDeleted(productCategory),
        sql`${productCategory.id} = ANY(${uuidArrayParam(ids)})`,
      ),
    );
}
