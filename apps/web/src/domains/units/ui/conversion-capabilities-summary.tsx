import type { UnitMapping } from "@cubby/schemas/unitmapping";
import { type ReactNode, useMemo } from "react";

import {
  BASE_KINDS,
  type BaseKind,
  type ConversionCoverage,
  type CoverageTier,
  conversionCoverage,
} from "~/lib/conversion-coverage";
import { StatusText } from "~/ui/primitives/status-text";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { CoverageChips, MacroChips } from "./coverage-chips";
import { KindIcon } from "./kind-icon";

const TIER_LABEL = {
  complete: "Complete",
  good: "Good",
  partial: "Partial",
  none: "None",
} satisfies Record<CoverageTier, string>;

const TIER_TONE = {
  complete: "positive",
  good: "positive",
  partial: "warning",
  none: "destructive",
} as const satisfies Record<
  CoverageTier,
  "positive" | "warning" | "muted" | "destructive"
>;

export function ConversionCapabilitiesSummary({
  mappings,
  coverage: suppliedCoverage,
  compact = false,
  showCoverage = false,
  showTier = false,
  kinds,
  action,
}: {
  mappings: UnitMapping[];
  /** Pre-computed product/ingredient coverage (honors measured prices without pooling). */
  coverage?: ConversionCoverage;
  compact?: boolean;
  showCoverage?: boolean;
  showTier?: boolean;
  kinds?: readonly BaseKind[];
  action?: ReactNode;
}) {
  const coverageKinds = kinds ?? BASE_KINDS;
  const needCoverage = !compact || showCoverage || showTier;
  const coverage = useMemo(
    () =>
      suppliedCoverage ??
      (needCoverage ? conversionCoverage(mappings, coverageKinds) : null),
    [suppliedCoverage, mappings, needCoverage, coverageKinds],
  );

  return (
    <Stack gap="sm">
      <Row align="center" justify="between">
        <Row align="center" gap="sm">
          {action}
          {coverage &&
            compact &&
            showTier &&
            (mappings.length > 0 || coverage.kindsCovered > 0) && (
              <StatusText
                tone={TIER_TONE[coverage.tier]}
                className="text-xs font-medium"
              >
                {TIER_LABEL[coverage.tier]}
              </StatusText>
            )}
          {coverage && compact && showCoverage && (
            <Row align="center" gap="tight">
              {coverageKinds.map((kind) => (
                <KindIcon
                  key={kind}
                  kind={kind}
                  lit={coverage.covered.has(kind)}
                  className="p-0.5" /* tight: compact coverage glyph */
                />
              ))}
            </Row>
          )}
          {coverage && !compact && (
            <StatusText
              tone={TIER_TONE[coverage.tier]}
              className="text-xs font-medium"
            >
              {TIER_LABEL[coverage.tier]}
            </StatusText>
          )}
        </Row>
      </Row>
      {coverage && !compact && (
        <Stack gap="sm">
          <CoverageChips
            covered={[...coverage.covered]}
            applicable={[...coverageKinds]}
          />
          <MacroChips mappings={mappings} />
        </Stack>
      )}
    </Stack>
  );
}
