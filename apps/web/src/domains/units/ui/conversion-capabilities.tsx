import type { UnitMapping } from "@cubby/schemas/unitmapping";
import { memo } from "react";

import type { BaseKind, ConversionCoverage } from "~/lib/conversion-coverage";
import type { ProductMappingInput } from "~/lib/unit-mapping-utils";

import { ConversionCapabilitiesSummary } from "./conversion-capabilities-summary";
import { ConversionDialog } from "./conversion-dialog";

interface ConversionCapabilitiesProps {
  mappings: UnitMapping[];
  coverage?: ConversionCoverage;
  product?: ProductMappingInput;
  products?: readonly ProductMappingInput[];
  hideConvertButton?: boolean;
  compact?: boolean;
  showCoverage?: boolean;
  showTier?: boolean;
  kinds?: readonly BaseKind[];
}

export const ConversionCapabilities = memo(function ConversionCapabilities({
  mappings,
  coverage,
  product,
  products,
  hideConvertButton = false,
  compact = false,
  showCoverage = false,
  showTier = false,
  kinds,
}: ConversionCapabilitiesProps) {
  return (
    <ConversionCapabilitiesSummary
      mappings={mappings}
      coverage={coverage}
      compact={compact}
      showCoverage={showCoverage}
      showTier={showTier}
      kinds={kinds}
      action={
        hideConvertButton ? undefined : (
          <ConversionDialog
            mappings={mappings}
            coverage={coverage}
            product={product}
            products={products}
            compact={compact}
            kinds={kinds}
          />
        )
      }
    />
  );
});
