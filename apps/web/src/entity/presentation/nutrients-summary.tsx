import {
  KEY_NUTRIENT_KEYS,
  type NutrientsPer100,
  TIER1_NUTRIENTS,
} from "@cubby/schemas/usda-food";
import type { ReactNode } from "react";

import { trimAmount } from "~/lib/nutrition-format";
import { Row } from "~/ui/surfaces/row";

// Short table headers — the one per-surface override of the long displayName.
// The ordered key membership is canonical in `@cubby/schemas/usda-food`
// (`KEY_NUTRIENT_KEYS`), shared with the unit-mapping macro chips so they can't
// drift; only these presentation labels live here.
const SHORT_LABEL = {
  kcal: "Cal",
  protein: "Protein",
  fat: "Fat",
  carbs: "Carbs",
  fiber: "Fiber",
  sodium: "Sodium",
} satisfies Record<(typeof KEY_NUTRIENT_KEYS)[number], string>;

export const KEY_NUTRIENTS = KEY_NUTRIENT_KEYS.map((key) => ({
  code: TIER1_NUTRIENTS[key].code,
  label: SHORT_LABEL[key],
  // Lowercased display unit ("kcal" / "g" / "mg") for the table column subhead.
  unit: TIER1_NUTRIENTS[key].unit.toLowerCase(),
}));

// Trim trailing-zero decimals: 450.0 → "450", 11.7 → "11.7".
export function NutrientsSummary({
  nutrients,
  basisSuffix,
}: {
  nutrients: NutrientsPer100;
  /** Optional basis suffix rendered beside non-empty chips so both disappear together. */
  basisSuffix?: ReactNode;
}) {
  // Show only the key nutrients that are present in the data, in priority order.
  const presentNutrients = KEY_NUTRIENTS.filter(
    (nutrient) => (nutrients[nutrient.code] ?? 0) > 0,
  );

  if (presentNutrients.length === 0) {
    return null;
  }

  const chips = (
    <Row wrap className="gap-0.5 text-2xs" /* tight */>
      {presentNutrients.map(({ code, label, unit }) => {
        const value = nutrients[code] ?? 0;
        return (
          <span
            key={code}
            className="inline-flex items-baseline gap-1 rounded-sm bg-muted px-1 py-0 whitespace-nowrap" /* tight: nutrient chip */
          >
            <span className="font-medium text-slate">
              {label.toUpperCase()}
            </span>
            <span className="text-highlight tabular-nums">
              {trimAmount(value)}
            </span>
            <span className="text-muted-foreground">{unit}</span>
          </span>
        );
      })}
    </Row>
  );

  if (!basisSuffix) return chips;
  return (
    <Row
      align="center"
      wrap
      gap="sm"
      className="text-2xs text-muted-foreground"
    >
      {chips}
      <span>{basisSuffix}</span>
    </Row>
  );
}
