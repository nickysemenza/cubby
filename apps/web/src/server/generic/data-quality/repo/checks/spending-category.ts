import { spendingCategory } from "~/server/db/retained-tables";
import { qualityRecords } from "~/server/generic/data-quality/repo/builders";
import { not } from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const loadSpendingCategoryQualityRecords = qualityRecords(
  "spendingCategory",
  spendingCategory,
  {
    itemizationExpectation: spendingCategory.itemizationExpectation,
    productExpectation: spendingCategory.productExpectation,
  },
);

/** Bump when the rules or their declared scoring metadata change. */
const SPENDING_CATEGORY_QUALITY_RULES_VERSION = 2;

// Policy readers use this category's own expectation. `not_expected` is a
// deliberate decision; only `unknown` remains a gap.
export const spendingCategoryChecks = defineStoredEntityChecks({
  entity: "spendingCategory",
  table: spendingCategory,
  rulesVersion: SPENDING_CATEGORY_QUALITY_RULES_VERSION,
  load: loadSpendingCategoryQualityRecords,
  checks: {
    spending_category_itemization_expectation: {
      pass: { itemizationExpectation: not("unknown") },
    },
    spending_category_product_expectation: {
      pass: { productExpectation: not("unknown") },
    },
  },
});
