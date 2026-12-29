import { describe, expect, it } from "vite-plus/test";

import { entityFieldModels } from "./entity-fields";
import type { ShortcodeEntity } from "./entity-manifest";
import {
  suggestApplyPolicy,
  type SuggestApplyPolicy,
} from "./field-suggestion-policy";
import { generatedFieldSuggestionPolicies } from "./generated/entity-field-suggestion-policy.gen";

describe("field suggestion apply policy", () => {
  it("defaults every currently unqualified suggest field to review and preserves offer policies", () => {
    const policies: readonly {
      entity: ShortcodeEntity;
      field: string;
      apply: SuggestApplyPolicy;
      mode: "fill" | "prune";
    }[] = generatedFieldSuggestionPolicies;
    const autoFields = policies.filter((policy) => policy.apply === "auto");
    const offerFields = policies.filter((policy) => policy.apply === "offer");
    const reviewFields = policies.filter((policy) => policy.apply === "review");

    expect(
      autoFields.map(({ entity, field, mode }) => [entity, field, mode]),
    ).toEqual([
      ["product", "colorFamily", "fill"],
      ["product", "secondaryColorFamily", "fill"],
      ["product", "garmentType", "fill"],
    ]);
    for (const { field } of autoFields) {
      const model = entityFieldModels.product.fields.find(
        ({ key }) => key === field,
      );
      expect(model?.control?.suggest?.fillOnly).toBe(true);
    }
    expect(
      offerFields.map((policy) => `${policy.entity}.${policy.field}`),
    ).toEqual(["expense.projectId", "expense.productId"]);
    expect(reviewFields).toHaveLength(
      policies.length - offerFields.length - autoFields.length,
    );
    expect(
      reviewFields.filter((policy) => policy.mode === "fill"),
    ).toHaveLength(39);
    expect(
      reviewFields.filter((policy) => policy.mode === "prune"),
    ).toHaveLength(2);
  });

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
