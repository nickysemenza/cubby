import { eslintCompatPlugin } from "@oxlint/plugins";

import {
  noAdHocCalendarDayRule,
  noAdHocNumberFormatRule,
  noDarkVariantRule,
  noDirectAiProviderUrlRule,
  noDirectClipboardWriteRule,
  noDirectColumnLayoutRule,
  noHandParsedCreateInputRule,
  noHandRolledRecordListRule,
  noHardcodedColorClassRule,
  noHardcodedSentryDsnRule,
  noInlineRgbaShadowRule,
  noKernelActionGuardRule,
  noManualCentRoundingRule,
  noNativeNumberDateInputRule,
  noNativeSelectRule,
  noPlaceholderEntityRefNameRule,
  noRawEntityShortcodeRule,
  noRawDetailsRule,
  noRawKbdRule,
  noRawPgPoolRule,
  noRawValueControlRule,
  noRawConsoleRule,
  noRawTableRule,
  noServerProcessEnvMutationRule,
  noServerSetIntervalRule,
  noSuggestionTableInsertRule,
  noUnboundedPageSizeRule,
  noUndefinedMoneyClassRule,
  preferSizeUtilityRule,
} from "./rules/generic-paths.ts";
import { noOrdinaryDialogBypassRule } from "./rules/no-ordinary-dialog-bypass.ts";
import { domainLayersRule } from "./rules/domain-layers.ts";
import { noArbitraryDynamicImportRule } from "./rules/no-arbitrary-dynamic-import.ts";
import { noDomainBarrelRule } from "./rules/no-domain-barrel.ts";
import { noDeepRelativeImportsRule } from "./rules/no-deep-relative-imports.ts";
import { noErrorToastInHandlerRule } from "./rules/no-error-toast-in-handler.ts";
import { noHandRolledPluralRule } from "./rules/no-hand-rolled-plural.ts";
import { noPlainErrorRefusalRule } from "./rules/no-plain-error-refusal.ts";
import { noRawDeletedAtPredicateRule } from "./rules/no-raw-deleted-at-predicate.ts";
import { noUncheckedReconcileNowRule } from "./rules/no-unchecked-reconcile-now.ts";
import { noEntityRosterRule } from "./rules/no-entity-roster.ts";
import { noRecordSetQueryExpansionRule } from "./rules/no-record-set-query-expansion.ts";
import { noRawEnumLiteralInSqlRule } from "./rules/no-raw-enum-literal-in-sql.ts";
import { noSwallowedCatchRule } from "./rules/no-swallowed-catch.ts";
import { noUnsafeIdentifiersRule } from "./rules/no-unsafe-identifiers.ts";
import { purchaseAgentBoundaryRule } from "./rules/purchase-agent-boundary.ts";
import {
  noUnstableHookDefaultRule,
  requireUseQueriesCombineRule,
} from "./rules/react-query-patterns.ts";
import { requireLiveRecordKeyFilterRule } from "./rules/require-live-record-key-filter.ts";
import { requireSoftDeleteFilterRule } from "./rules/require-soft-delete-filter.ts";
import {
  noRqbObjectWhereRule,
  noUnparenthesizedSqlOrInAndRule,
} from "./rules/sql-and-rqb-safety.ts";
import {
  noDisabledOrRetriedTestsRule,
  noE2eWorkerScopedUseRule,
  noPnpmInTestsRule,
} from "./rules/test-hygiene.ts";

/** Cubby-specific Oxlint rules ported from one-off `scripts/check-*.ts` gates. */
const cubbyPlugin = eslintCompatPlugin({
  meta: { name: "cubby" },
  rules: {
    "no-ordinary-dialog-bypass": noOrdinaryDialogBypassRule,
    "domain-layers": domainLayersRule,
    "no-arbitrary-dynamic-import": noArbitraryDynamicImportRule,
    "no-domain-barrel": noDomainBarrelRule,
    "no-deep-relative-imports": noDeepRelativeImportsRule,
    "no-ad-hoc-calendar-day": noAdHocCalendarDayRule,
    "no-ad-hoc-number-format": noAdHocNumberFormatRule,
    "no-dark-variant": noDarkVariantRule,
    "prefer-size-utility": preferSizeUtilityRule,
    "no-inline-rgba-shadow": noInlineRgbaShadowRule,
    "no-hardcoded-color-class": noHardcodedColorClassRule,
    "no-undefined-money-class": noUndefinedMoneyClassRule,
    "no-manual-cent-rounding": noManualCentRoundingRule,
    "no-raw-kbd": noRawKbdRule,
    "no-direct-column-layout": noDirectColumnLayoutRule,
    "no-direct-clipboard-write": noDirectClipboardWriteRule,
    "no-server-set-interval": noServerSetIntervalRule,
    "no-suggestion-table-insert": noSuggestionTableInsertRule,
    "no-raw-pg-pool": noRawPgPoolRule,
    "no-server-process-env-mutation": noServerProcessEnvMutationRule,
    "no-hardcoded-sentry-dsn": noHardcodedSentryDsnRule,
    "no-direct-ai-provider-url": noDirectAiProviderUrlRule,
    "no-unstable-hook-default": noUnstableHookDefaultRule,
    "require-use-queries-combine": requireUseQueriesCombineRule,
    "no-rqb-object-where": noRqbObjectWhereRule,
    "no-unparenthesized-sql-or-in-and": noUnparenthesizedSqlOrInAndRule,
    "no-disabled-or-retried-tests": noDisabledOrRetriedTestsRule,
    "no-e2e-worker-scoped-use": noE2eWorkerScopedUseRule,
    "no-pnpm-in-tests": noPnpmInTestsRule,
    "no-error-toast-in-handler": noErrorToastInHandlerRule,
    "no-hand-parsed-create-input": noHandParsedCreateInputRule,
    "no-hand-rolled-plural": noHandRolledPluralRule,
    "no-hand-rolled-record-list": noHandRolledRecordListRule,
    "no-kernel-action-guard": noKernelActionGuardRule,
    "no-native-select": noNativeSelectRule,
    "no-native-number-date-input": noNativeNumberDateInputRule,
    "no-placeholder-entity-ref-name": noPlaceholderEntityRefNameRule,
    "no-raw-entity-shortcode": noRawEntityShortcodeRule,
    "no-raw-details": noRawDetailsRule,
    "no-raw-value-control": noRawValueControlRule,
    "no-raw-console": noRawConsoleRule,
    "no-raw-deleted-at-predicate": noRawDeletedAtPredicateRule,
    "no-plain-error-refusal": noPlainErrorRefusalRule,
    "no-unchecked-reconcile-now": noUncheckedReconcileNowRule,
    "no-entity-roster": noEntityRosterRule,
    "no-raw-enum-literal-in-sql": noRawEnumLiteralInSqlRule,
    "no-record-set-query-expansion": noRecordSetQueryExpansionRule,
    "no-raw-table": noRawTableRule,
    "no-unbounded-page-size": noUnboundedPageSizeRule,
    "no-swallowed-catch": noSwallowedCatchRule,
    "no-unsafe-identifiers": noUnsafeIdentifiersRule,
    "purchase-agent-boundary": purchaseAgentBoundaryRule,
    "require-live-record-key-filter": requireLiveRecordKeyFilterRule,
    "require-soft-delete-filter": requireSoftDeleteFilterRule,
  },
});

export default cubbyPlugin;
