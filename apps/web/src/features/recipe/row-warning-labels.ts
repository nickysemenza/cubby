import type { RowDiagnosticOut } from "@cubby/schemas/recipe-shared";

export type RowWarningCode = NonNullable<
  RowDiagnosticOut["warnings"]
>[number]["code"];

/** Short badge label and one-line explanation for each costing row warning. */
export const rowWarningLabels = {
  raw_cooked_mismatch: {
    label: "Raw vs cooked",
    explanation:
      "The nutrition source is for a different state (raw or cooked) than the recipe line.",
  },
  subrecipe_weight_yield_missing: {
    label: "Sub-recipe yield weight missing",
    explanation:
      "The sub-recipe has no yield weight, so this line can't be weighed or costed by mass.",
  },
  subrecipe_yield_unit_mismatch: {
    label: "Sub-recipe yield unit mismatch",
    explanation:
      "The sub-recipe's declared yield unit can't convert to the unit written on this line.",
  },
  suspicious_unit_conversion: {
    label: "Suspicious unit conversion",
    explanation:
      'This line\'s weight or cost per count unit is extreme, often a package mapped as "whole" instead of "each".',
  },
  improbable_energy_density: {
    label: "Improbable energy density",
    explanation:
      "Computed energy is above 9.5 kcal/g, which no food reaches. A kcal or unit mapping is likely wrong.",
  },
} as const satisfies Record<
  RowWarningCode,
  { label: string; explanation: string }
>;
