import type { UnitMapping } from "@cubby/schemas/unitmapping";

import { unitKindOrNull } from "~/lib/wasm";

const isNutrientUnit = (unit: string) =>
  unitKindOrNull(unit)?.startsWith("nutrient:") ?? false;

/** A mapping belongs in the graph's nutrient layer if either endpoint does. */
export const isNutrientUnitMapping = (mapping: UnitMapping) =>
  isNutrientUnit(mapping.a.unit) || isNutrientUnit(mapping.b.unit);
