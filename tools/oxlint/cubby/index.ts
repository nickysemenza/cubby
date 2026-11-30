import { eslintCompatPlugin } from "@oxlint/plugins";

import {
  noAdHocCalendarDayRule,
  noAdHocNumberFormatRule,
  noHandParsedCreateInputRule,
  noHandRolledRecordListRule,
  noKernelActionGuardRule,
  noNativeNumberDateInputRule,
  noNativeSelectRule,
  noRawDetailsRule,
  noRawValueControlRule,
  noRawConsoleRule,
  noRawTableRule,
  noUnboundedPageSizeRule,
} from "./rules/generic-paths.ts";
import { noOrdinaryDialogBypassRule } from "./rules/no-ordinary-dialog-bypass.ts";
import { domainLayersRule } from "./rules/domain-layers.ts";
import { noDomainBarrelRule } from "./rules/no-domain-barrel.ts";
import { noDeepRelativeImportsRule } from "./rules/no-deep-relative-imports.ts";
import { noErrorToastInHandlerRule } from "./rules/no-error-toast-in-handler.ts";
import { noHandRolledPluralRule } from "./rules/no-hand-rolled-plural.ts";
import { noRawDeletedAtPredicateRule } from "./rules/no-raw-deleted-at-predicate.ts";
import { noEntityRosterRule } from "./rules/no-entity-roster.ts";
import { noRecordSetQueryExpansionRule } from "./rules/no-record-set-query-expansion.ts";
import { noRawEnumLiteralInSqlRule } from "./rules/no-raw-enum-literal-in-sql.ts";
import { noSwallowedCatchRule } from "./rules/no-swallowed-catch.ts";
import { noUnsafeIdentifiersRule } from "./rules/no-unsafe-identifiers.ts";
import { purchaseAgentBoundaryRule } from "./rules/purchase-agent-boundary.ts";
import { requireSoftDeleteFilterRule } from "./rules/require-soft-delete-filter.ts";

import {
  noUppercaseUtilityRule,
  noLargeRadiusRule,
  noShadowUtilityRule,
  noArbitraryFontSizeRule,
  noHandRolledPanelRule,
  noRawKbdRule,
  noHandRolledChipRule,
  noRawSpinnerRule,
} from "./rules/visual-conventions.ts";

/** Cubby-specific Oxlint rules ported from one-off `scripts/check-*.ts` gates. */
const cubbyPlugin = eslintCompatPlugin({
  meta: { name: "cubby" },
  rules: {
    "no-uppercase-utility": noUppercaseUtilityRule,
    "no-large-radius": noLargeRadiusRule,
    "no-shadow-utility": noShadowUtilityRule,
    "no-arbitrary-font-size": noArbitraryFontSizeRule,
    "no-hand-rolled-panel": noHandRolledPanelRule,
    "no-hand-rolled-chip": noHandRolledChipRule,
    "no-raw-spinner": noRawSpinnerRule,
    "no-raw-kbd": noRawKbdRule,
    "no-ordinary-dialog-bypass": noOrdinaryDialogBypassRule,
    "domain-layers": domainLayersRule,
    "no-domain-barrel": noDomainBarrelRule,
    "no-deep-relative-imports": noDeepRelativeImportsRule,
    "no-ad-hoc-calendar-day": noAdHocCalendarDayRule,
    "no-ad-hoc-number-format": noAdHocNumberFormatRule,
    "no-error-toast-in-handler": noErrorToastInHandlerRule,
    "no-hand-parsed-create-input": noHandParsedCreateInputRule,
    "no-hand-rolled-plural": noHandRolledPluralRule,
    "no-hand-rolled-record-list": noHandRolledRecordListRule,
    "no-kernel-action-guard": noKernelActionGuardRule,
    "no-native-select": noNativeSelectRule,
    "no-native-number-date-input": noNativeNumberDateInputRule,
    "no-raw-details": noRawDetailsRule,
    "no-raw-value-control": noRawValueControlRule,
    "no-raw-console": noRawConsoleRule,
    "no-raw-deleted-at-predicate": noRawDeletedAtPredicateRule,
    "no-entity-roster": noEntityRosterRule,
    "no-raw-enum-literal-in-sql": noRawEnumLiteralInSqlRule,
    "no-record-set-query-expansion": noRecordSetQueryExpansionRule,
    "no-raw-table": noRawTableRule,
    "no-unbounded-page-size": noUnboundedPageSizeRule,
    "no-swallowed-catch": noSwallowedCatchRule,
    "no-unsafe-identifiers": noUnsafeIdentifiersRule,
    "purchase-agent-boundary": purchaseAgentBoundaryRule,
    "require-soft-delete-filter": requireSoftDeleteFilterRule,
  },
});

export default cubbyPlugin;
