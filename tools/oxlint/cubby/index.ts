import { eslintCompatPlugin } from "vite-plus/lint/plugins";

import {
  noDualYAxisRule,
  noPieChartRule,
  noRawSvgChartRule,
  noRawTablePrimitiveRule,
  noRawToFixedRule,
  noRepeatedMatrixCurrencyRule,
  requireChartCardRule,
} from "./rules/data-ink.ts";
import {
  classTextRules,
  noNativeNumberDateInputRule,
  noPlaceholderEntityRefNameRule,
  noRawEntityShortcodeRule,
  noServerProcessEnvMutationRule,
  urlLiteralRules,
} from "./rules/generic-paths.ts";
import {
  noRawDeletedAtPredicateRule,
  requireSoftDeleteFilterRule,
} from "./rules/liveness.ts";
import { noAdHocOrderKeyRule } from "./rules/no-ad-hoc-order-key.ts";
import { noArbitraryDynamicImportRule } from "./rules/no-arbitrary-dynamic-import.ts";
import { noBarrelReexportRule } from "./rules/no-barrel-reexport.ts";
import { noFlexWrapZeroBasisRule } from "./rules/no-flex-wrap-zero-basis.ts";
import { noInlineDisplayFormatRule } from "./rules/no-inline-display-format.ts";
import { noModelIdLiteralRule } from "./rules/no-model-id-literal.ts";
import { noRawEnumLiteralInSqlRule } from "./rules/no-raw-enum-literal-in-sql.ts";
import { noSwallowedCatchRule } from "./rules/no-swallowed-catch.ts";
import {
  noFlatRqbQueryRule,
  noRqbObjectWhereRule,
  noUnparenthesizedSqlOrInAndRule,
} from "./rules/sql-and-rqb-safety.ts";
import { sqlParameterShapeRule } from "./rules/sql-parameter-shape.ts";
import { noPnpmInTestsRule } from "./rules/test-hygiene.ts";

/**
 * Cubby-specific Oxlint rules for DB/Worker safety, architecture, and
 * design-system invariants. Bans a built-in rule can express (elements,
 * imports, properties, globals, vi methods) live in `tools/vite/lint.ts`.
 */
const cubbyPlugin = eslintCompatPlugin({
  meta: { name: "cubby" },
  rules: {
    ...classTextRules,
    ...urlLiteralRules,
    "no-ad-hoc-order-key": noAdHocOrderKeyRule,
    "no-arbitrary-dynamic-import": noArbitraryDynamicImportRule,
    "no-barrel-reexport": noBarrelReexportRule,
    "no-dual-y-axis": noDualYAxisRule,
    "no-flat-rqb-query": noFlatRqbQueryRule,
    "no-flex-wrap-zero-basis": noFlexWrapZeroBasisRule,
    "no-inline-display-format": noInlineDisplayFormatRule,
    "no-model-id-literal": noModelIdLiteralRule,
    "no-native-number-date-input": noNativeNumberDateInputRule,
    "no-pie-chart": noPieChartRule,
    "no-placeholder-entity-ref-name": noPlaceholderEntityRefNameRule,
    "no-pnpm-in-tests": noPnpmInTestsRule,
    "no-raw-deleted-at-predicate": noRawDeletedAtPredicateRule,
    "no-raw-entity-shortcode": noRawEntityShortcodeRule,
    "no-raw-enum-literal-in-sql": noRawEnumLiteralInSqlRule,
    "no-raw-svg-chart": noRawSvgChartRule,
    "no-raw-table-primitive": noRawTablePrimitiveRule,
    "no-raw-to-fixed": noRawToFixedRule,
    "no-repeated-matrix-currency": noRepeatedMatrixCurrencyRule,
    "no-rqb-object-where": noRqbObjectWhereRule,
    "no-server-process-env-mutation": noServerProcessEnvMutationRule,
    "no-swallowed-catch": noSwallowedCatchRule,
    "no-unparenthesized-sql-or-in-and": noUnparenthesizedSqlOrInAndRule,
    "require-chart-card": requireChartCardRule,
    "require-soft-delete-filter": requireSoftDeleteFilterRule,
    "sql-parameter-shape": sqlParameterShapeRule,
  },
});

export default cubbyPlugin;
