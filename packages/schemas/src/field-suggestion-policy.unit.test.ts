import { describe, expect, it } from "vite-plus/test";

import { entityFieldModels } from "./entity-fields";
import { suggestApplyPolicy } from "./field-suggestion-policy";
import { generatedFieldSuggestionPolicies } from "./generated/entity-field-suggestion-policy.gen";

describe("field suggestion apply policy", () => {
  it("falls back to review for undeclared fields and matches generated policy lookups", () => {
    expect(suggestApplyPolicy("product", "emoji")).toBe("review");
    for (const policy of generatedFieldSuggestionPolicies) {
      expect(suggestApplyPolicy(policy.entity, policy.field)).toBe(
        policy.apply,
      );
    }
    const field = entityFieldModels.task.fields.find(
      (candidate) => candidate.key === "trade",
    );
    expect(field?.control?.suggest?.apply).toBe("review");
  });
});
