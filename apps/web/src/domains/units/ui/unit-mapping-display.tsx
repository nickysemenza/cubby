import type { UnitMapping } from "@cubby/schemas/unitmapping";

import type { BaseKind, ConversionCoverage } from "~/lib/conversion-coverage";
import type { PerUnitPrices } from "~/lib/price-mapping-utils";
import type { ProductMappingInput } from "~/lib/unit-mapping-utils";
import { Stack } from "~/ui/surfaces/stack";

import { ConversionCapabilities } from "./conversion-capabilities";
import { UnitPriceLine } from "./unit-price-line";

interface UnitMappingDisplayProps {
  mappings: UnitMapping[];
  /** Pre-computed coverage (honors measured prices and avoids pooling multi-product prices). */
  coverage?: ConversionCoverage;
  /** Linked products for average-aware, isolated money conversions in the dialog. */
  products?: readonly ProductMappingInput[];
  /** Pre-computed unit prices from `product_display_batch` (never pooled across products). */
  prices?: PerUnitPrices | null;
  title?: string;
  /** Compact mode hides the conversion grid, showing only Convert button and count */
  compact?: boolean;
  /** Show the kind-coverage icons even in compact mode (opt-in per column width). */
  showCoverage?: boolean;
  /** Show the one-word coverage tier (Complete/Good/Partial/None) in compact mode. */
  showTier?: boolean;
  /** Measurement-kind universe to grade against (USDA passes USDA_KINDS). */
  kinds?: readonly BaseKind[];
  /**
   * Show the derived per-unit price beside the coverage chips.
   *
   * Off by default because the two consumers differ: a USDA food has no price
   * by definition (which is why USDA_KINDS drops money), so the line would
   * always be empty there and only cost a WASM call per row.
   */
  showUnitPrice?: boolean;
}

export const UnitMappingDisplay: React.FC<UnitMappingDisplayProps> = ({
  mappings,
  coverage,
  products,
  prices,
  title = "Unit Conversions",
  compact = false,
  showCoverage = false,
  showTier = false,
  kinds,
  showUnitPrice = false,
}) => {
  return (
    <div>
      {title && <h3 className="mb-4 font-heading font-medium">{title}</h3>}
      <Stack gap="md">
        <ConversionCapabilities
          mappings={mappings}
          coverage={coverage}
          products={products}
          compact={compact}
          showCoverage={showCoverage}
          showTier={showTier}
          kinds={kinds}
        />
        {showUnitPrice && (
          <UnitPriceLine
            mappings={mappings}
            prices={prices}
            compact={compact}
          />
        )}
      </Stack>
    </div>
  );
};
