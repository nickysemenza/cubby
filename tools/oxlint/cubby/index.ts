import { eslintCompatPlugin } from "vite-plus/lint/plugins";

import { domainLayersRule } from "./rules/domain-layers.ts";
import {
  noDarkVariantRule,
  noDirectAiProviderUrlRule,
  noDirectClipboardWriteRule,
  noDirectColumnLayoutRule,
  noHardcodedColorClassRule,
  noHardcodedSentryDsnRule,
  noInlineRgbaShadowRule,
  noNativeNumberDateInputRule,
  noNativeSelectRule,
  noPlaceholderEntityRefNameRule,
  noRawDetailsRule,
  noRawEntityShortcodeRule,
  noRawKbdRule,
  noRawPgPoolRule,
  noRawTableRule,
  noServerProcessEnvMutationRule,
  noSubFloorTextSizeRule,
  noUndefinedMoneyClassRule,
  preferSizeUtilityRule,
} from "./rules/generic-paths.ts";
import { noServerCoreDomainImportRule } from "./rules/server-core-boundaries.ts";
import { noArbitraryDynamicImportRule } from "./rules/no-arbitrary-dynamic-import.ts";
import { noDirectIconImportRule } from "./rules/no-direct-icon-import.ts";
import { noDomainBarrelRule } from "./rules/no-domain-barrel.ts";
import { noEntityRosterRule } from "./rules/no-entity-roster.ts";
import { noInlineDisplayFormatRule } from "./rules/no-inline-display-format.ts";
import { noModuleMockingRule } from "./rules/no-module-mocking.ts";
import { noOrdinaryDialogBypassRule } from "./rules/no-ordinary-dialog-bypass.ts";
import { noRawDeletedAtPredicateRule } from "./rules/no-raw-deleted-at-predicate.ts";
import { noRawEnumLiteralInSqlRule } from "./rules/no-raw-enum-literal-in-sql.ts";
import { noRecordSetQueryExpansionRule } from "./rules/no-record-set-query-expansion.ts";
import { noSwallowedCatchRule } from "./rules/no-swallowed-catch.ts";
import { noUnsafeSqlArrayInterpolationRule } from "./rules/no-unsafe-sql-array-interpolation.ts";
import { purchaseAgentBoundaryRule } from "./rules/purchase-agent-boundary.ts";
import { requireSoftDeleteFilterRule } from "./rules/require-soft-delete-filter.ts";
import {
  noFlatRqbQueryRule,
  noRqbObjectWhereRule,
  noUnparenthesizedSqlOrInAndRule,
} from "./rules/sql-and-rqb-safety.ts";
import {
  noDisabledOrRetriedTestsRule,
  noE2eWorkerScopedUseRule,
  noPnpmInTestsRule,
} from "./rules/test-hygiene.ts";

/** Cubby-specific Oxlint rules for DB/Worker safety, architecture, and design-system invariants. */
const cubbyPlugin = eslintCompatPlugin({
  meta: { name: "cubby" },
  rules: {
    "domain-layers": domainLayersRule,
    "no-server-core-domain-import": noServerCoreDomainImportRule,
    "no-arbitrary-dynamic-import": noArbitraryDynamicImportRule,
    "no-dark-variant": noDarkVariantRule,
    "no-direct-ai-provider-url": noDirectAiProviderUrlRule,
    "no-direct-clipboard-write": noDirectClipboardWriteRule,
    "no-direct-column-layout": noDirectColumnLayoutRule,
    "no-direct-icon-import": noDirectIconImportRule,
    "no-disabled-or-retried-tests": noDisabledOrRetriedTestsRule,
    "no-domain-barrel": noDomainBarrelRule,
    "no-e2e-worker-scoped-use": noE2eWorkerScopedUseRule,
    "no-entity-roster": noEntityRosterRule,
    "no-flat-rqb-query": noFlatRqbQueryRule,
    "no-hardcoded-color-class": noHardcodedColorClassRule,
    "no-hardcoded-sentry-dsn": noHardcodedSentryDsnRule,
    "no-inline-display-format": noInlineDisplayFormatRule,
    "no-inline-rgba-shadow": noInlineRgbaShadowRule,
    "no-module-mocking": noModuleMockingRule,
    "no-native-number-date-input": noNativeNumberDateInputRule,
    "no-native-select": noNativeSelectRule,
    "no-ordinary-dialog-bypass": noOrdinaryDialogBypassRule,
    "no-placeholder-entity-ref-name": noPlaceholderEntityRefNameRule,
    "no-pnpm-in-tests": noPnpmInTestsRule,
    "no-raw-deleted-at-predicate": noRawDeletedAtPredicateRule,
    "no-raw-details": noRawDetailsRule,
    "no-raw-entity-shortcode": noRawEntityShortcodeRule,
    "no-raw-enum-literal-in-sql": noRawEnumLiteralInSqlRule,
    "no-raw-kbd": noRawKbdRule,
    "no-raw-pg-pool": noRawPgPoolRule,
    "no-raw-table": noRawTableRule,
    "no-record-set-query-expansion": noRecordSetQueryExpansionRule,
    "no-rqb-object-where": noRqbObjectWhereRule,
    "no-server-process-env-mutation": noServerProcessEnvMutationRule,
    "no-sub-floor-text-size": noSubFloorTextSizeRule,
    "no-swallowed-catch": noSwallowedCatchRule,
    "no-undefined-money-class": noUndefinedMoneyClassRule,
    "no-unparenthesized-sql-or-in-and": noUnparenthesizedSqlOrInAndRule,
    "no-unsafe-sql-array-interpolation": noUnsafeSqlArrayInterpolationRule,
    "prefer-size-utility": preferSizeUtilityRule,
    "purchase-agent-boundary": purchaseAgentBoundaryRule,
    "require-soft-delete-filter": requireSoftDeleteFilterRule,
  },
});

export default cubbyPlugin;
