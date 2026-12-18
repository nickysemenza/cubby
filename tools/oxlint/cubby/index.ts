import { eslintCompatPlugin } from "vite-plus/lint/plugins";

import { domainLayersRule } from "./rules/domain-layers.ts";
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
import { noArbitraryDynamicImportRule } from "./rules/no-arbitrary-dynamic-import.ts";
import { noInlineDisplayFormatRule } from "./rules/no-inline-display-format.ts";
import { noRawEnumLiteralInSqlRule } from "./rules/no-raw-enum-literal-in-sql.ts";
import { noSwallowedCatchRule } from "./rules/no-swallowed-catch.ts";
import {
  noFlatRqbQueryRule,
  noRqbObjectWhereRule,
  noUnparenthesizedSqlOrInAndRule,
} from "./rules/sql-and-rqb-safety.ts";
import { sqlParameterShapeRule } from "./rules/sql-parameter-shape.ts";
import {
  noE2eWorkerScopedUseRule,
  noPlaywrightSkipOrRetriesRule,
  noPnpmInTestsRule,
} from "./rules/test-hygiene.ts";

/**
 * Cubby-specific Oxlint rules for DB/Worker safety, architecture, and
 * design-system invariants. Bans a built-in rule can express (elements,
 * imports, properties, globals, vi methods) live in `vite.config.ts`.
 */
const cubbyPlugin = eslintCompatPlugin({
  meta: { name: "cubby" },
  rules: {
    ...classTextRules,
    ...urlLiteralRules,
    "domain-layers": domainLayersRule,
    "no-arbitrary-dynamic-import": noArbitraryDynamicImportRule,
    "no-e2e-worker-scoped-use": noE2eWorkerScopedUseRule,
    "no-flat-rqb-query": noFlatRqbQueryRule,
    "no-inline-display-format": noInlineDisplayFormatRule,
    "no-native-number-date-input": noNativeNumberDateInputRule,
    "no-placeholder-entity-ref-name": noPlaceholderEntityRefNameRule,
    "no-playwright-skip-or-retries": noPlaywrightSkipOrRetriesRule,
    "no-pnpm-in-tests": noPnpmInTestsRule,
    "no-raw-deleted-at-predicate": noRawDeletedAtPredicateRule,
    "no-raw-entity-shortcode": noRawEntityShortcodeRule,
    "no-raw-enum-literal-in-sql": noRawEnumLiteralInSqlRule,
    "no-rqb-object-where": noRqbObjectWhereRule,
    "no-server-process-env-mutation": noServerProcessEnvMutationRule,
    "no-swallowed-catch": noSwallowedCatchRule,
    "no-unparenthesized-sql-or-in-and": noUnparenthesizedSqlOrInAndRule,
    "require-soft-delete-filter": requireSoftDeleteFilterRule,
    "sql-parameter-shape": sqlParameterShapeRule,
  },
});

export default cubbyPlugin;
