import type { ProductShortcode } from "@cubby/schemas/identifiers";
import type { UnitMapping, UnitMappingInput } from "@cubby/schemas/unitmapping";
import { lazy, Suspense, useId, useMemo, useState } from "react";

import type { BaseKind, ConversionCoverage } from "~/lib/conversion-coverage";
import {
  filterDisplayMappings,
  type PerUnitPrices,
} from "~/lib/price-mapping-utils";
import type { ProductQuoteInput } from "~/lib/unit-mapping-utils";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Label } from "~/ui/primitives/label";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { ConversionCapabilities } from "./conversion-capabilities";
import { ServingAliasField } from "./serving-alias-field";
import { isNutrientUnitMapping } from "./unit-mapping-nutrients";
import { UnitPriceLine } from "./unit-price-line";
import { UnitMappingsTable } from "./unitmappingstable";

// The network renderer only matters when the graph is actually expanded, so
// keep it out of the default detail-page bundle — same lazy pattern RecipeDetail
// uses for its charts.
const UnitMappingGraph = lazy(() =>
  import("./unit-mapping-graph").then((m) => ({
    default: m.UnitMappingGraph,
  })),
);

/**
 * The one rich unit-mapping surface: coverage chips (big-4 + macros) over a
 * collapsible, lazy-loaded node-link graph and the source-attributed mappings
 * table. Adopted by product and ingredient detail sections.
 */
export function UnitCoveragePanel({
  mappings,
  prices,
  coverage,
  product,
  kinds,
  hideConvertButton = false,
  defaultGraphOpen = false,
  showCoverage = true,
  servingAlias,
}: {
  mappings: UnitMapping[];
  /** Pre-computed unit prices from `product_display_batch`. */
  prices?: PerUnitPrices | null;
  /** Pre-computed product coverage (honors measured prices). */
  coverage?: ConversionCoverage;
  /** Single-product input for Convert dialog money resolution. */
  product?: ProductQuoteInput;
  /** Measurement-kind universe to grade against (USDA passes USDA_KINDS). */
  kinds?: readonly BaseKind[];
  hideConvertButton?: boolean;
  /** Start with the graph expanded (the Convert dialog opts in). */
  defaultGraphOpen?: boolean;
  /**
   * Show the food-coverage capabilities block (big-4/calorie chips + tier).
   * Non-food (household/garage) products pass `false` — food unit coverage
   * (calories, price) is meaningless for them, so only the raw mappings table
   * (if any) and the graph render.
   */
  showCoverage?: boolean;
  /**
   * Opt into the "1 serving = X g" quick-add row. Only a single product owns a
   * concrete `unitMappings` array to append to — an ingredient's mappings
   * aggregate across all its linked products, so ingredient-detail omits this
   * and only product-detail passes it.
   */
  servingAlias?: {
    productId: ProductShortcode;
    storedMappings: UnitMappingInput[];
  };
}) {
  const [showNutrients, setShowNutrients] = useState(false);
  const showNutrientsId = useId();

  const displayMappings = useMemo(
    () => filterDisplayMappings(mappings),
    [mappings],
  );

  // Nutrient edges (USDA per-nutrient `100 g = X g protein`, macro labels, …) are
  // hidden from the graph by default — they explode the node count and aren't
  // about convertibility — so offer a toggle when there are any to reveal.
  const nutrientCount = useMemo(
    () => displayMappings.filter(isNutrientUnitMapping).length,
    [displayMappings],
  );

  return (
    <Stack gap="sm">
      <UnitPriceLine mappings={mappings} product={product} prices={prices} />

      {showCoverage && (
        <ConversionCapabilities
          mappings={mappings}
          coverage={coverage}
          product={product}
          kinds={kinds}
          hideConvertButton={hideConvertButton}
        />
      )}

      <Disclosure summary="Conversion graph" defaultOpen={defaultGraphOpen}>
        <Stack gap="sm">
          {nutrientCount > 0 && (
            <Row align="center" gap="sm">
              <Checkbox
                id={showNutrientsId}
                checked={showNutrients}
                onCheckedChange={(c) => setShowNutrients(c)}
              />
              <Label htmlFor={showNutrientsId} className="text-sm">
                Show nutrient mappings ({nutrientCount})
              </Label>
            </Row>
          )}
          <Suspense
            fallback={<Skeleton className="h-[260px] w-full rounded-sheet" />}
          >
            <UnitMappingGraph
              mappings={displayMappings}
              includeNutrients={showNutrients}
            />
          </Suspense>
        </Stack>
      </Disclosure>

      {servingAlias && (
        <ServingAliasField
          productId={servingAlias.productId}
          storedMappings={servingAlias.storedMappings}
          previewMappings={mappings}
        />
      )}

      <UnitMappingsTable
        mappings={displayMappings}
        kinds={kinds}
        covered={coverage?.covered}
        recordId={servingAlias?.productId}
      />
    </Stack>
  );
}
