import { eslintCompatPlugin } from "@oxlint/plugins";

import { noDirectQueryInvalidationRule } from "./rules/no-direct-query-invalidation.ts";
import { noModuleMockingRule } from "./rules/no-module-mocking.ts";
import { noUnsafeSqlArrayInterpolationRule } from "./rules/no-unsafe-sql-array-interpolation.ts";
import { requireSafetyCommentForTypeAssertionRule } from "./rules/require-safety-comment-for-type-assertion.ts";

/** Generic Oxlint rules that reject low-evidence and low-signal implementation patterns. */
const antiSlopPlugin = eslintCompatPlugin({
  meta: { name: "anti-slop" },
  rules: {
    "no-direct-query-invalidation": noDirectQueryInvalidationRule,
    "no-module-mocking": noModuleMockingRule,
    "no-unsafe-sql-array-interpolation": noUnsafeSqlArrayInterpolationRule,
    "require-safety-comment-for-type-assertion":
      requireSafetyCommentForTypeAssertionRule,
  },
});

export default antiSlopPlugin;
