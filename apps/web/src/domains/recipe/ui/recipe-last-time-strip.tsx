import type { RecipeYield } from "@cubby/schemas/recipe-shared";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { product as productOperations } from "~/integrations/tanstack-query/generated/domains/product.gen";
import { recipe as recipeOperations } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { formatDateSpan } from "~/lib/date-span";
import { formatCount } from "~/lib/number-format";
import { formatYieldContainersLabel } from "~/lib/preparation-yield";
import { safeConvertAmount } from "~/lib/recipe-costing";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Eyebrow } from "~/ui/primitives/eyebrow";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

const scaledYieldVolumeMl = (
  recipeYield: RecipeYield | null | undefined,
  factor: number,
): number | null => {
  if (!recipeYield || !Number.isFinite(factor) || factor <= 0) return null;
  const candidates = [recipeYield, ...(recipeYield.equivalents ?? [])];
  for (const candidate of candidates) {
    const ml = safeConvertAmount(candidate, [], "volume");
    if (ml.isOk() && ml.value.value > 0) {
      return ml.value.value * factor;
    }
  }
  return null;
};

const formatLiters = (ml: number): string =>
  ml >= 1000 ? `${formatCount(ml / 1000, 1)} L` : `${Math.round(ml)} mL`;

/**
 * Quiet pre-cook strip on Recipe Summary:
 * - "Last time" card showing the most recent genuine cook (scale, yield, note)
 *   plus a disclosure of older cooks.
 * - Quiet capacity tip shown ONLY when the scaled volume exceeds a smaller
 *   owned vessel's `usableCapacityMl`.
 */
export function RecipeLastTimeStrip({
  recipeId,
  recipeYield,
  factor,
  onFactorChange,
  enabled,
}: {
  recipeId: Parameters<
    typeof recipeOperations.previousCooks.queryOptions
  >[0]["id"];
  recipeYield: RecipeYield | null | undefined;
  factor: number;
  onFactorChange: (factor: number) => void;
  enabled: boolean;
}) {
  const previousQuery = useQuery({
    ...recipeOperations.previousCooks.queryOptions({ id: recipeId, limit: 5 }),
    enabled,
  });
  const equipmentQuery = useQuery({
    ...productOperations.kitchenEquipment.queryOptions(undefined),
    enabled,
  });

  const cooks = previousQuery.data?.items ?? [];
  const latest = cooks[0] ?? null;
  const older = cooks.slice(1);

  const potTip = useMemo(() => {
    const volMl = scaledYieldVolumeMl(recipeYield, factor);
    if (volMl == null) return null;
    const vessels = (equipmentQuery.data ?? [])
      .filter(
        (item): item is typeof item & { usableCapacityMl: number } =>
          item.usableCapacityMl != null && item.usableCapacityMl > 0,
      )
      .sort((a, b) => a.usableCapacityMl - b.usableCapacityMl);
    if (vessels.length === 0) return null;
    const tooSmall = vessels.filter((v) => v.usableCapacityMl < volMl);
    if (tooSmall.length === 0) return null;
    const largestTooSmall = tooSmall[tooSmall.length - 1]!;
    const fitting = vessels.find((v) => v.usableCapacityMl >= volMl) ?? null;
    return {
      volMl,
      tooSmall: largestTooSmall,
      fitting,
    };
  }, [equipmentQuery.data, factor, recipeYield]);

  if (!latest && !potTip) return null;

  const latestYield =
    latest?.actualYieldGrams != null
      ? `Made ${formatCount(latest.actualYieldGrams, 0)} g`
      : latest?.estimatedYieldGrams != null
        ? `Est. ${formatCount(latest.estimatedYieldGrams, 0)} g`
        : null;
  const latestContainers = formatYieldContainersLabel(latest?.yieldDetails);
  const scaleDiffers =
    latest != null && Math.abs(latest.scale - factor) > 0.005;

  return (
    <Stack gap="sm" className="print:hidden">
      {potTip ? (
        <div className="rounded-sheet border border-hairline-strong bg-sheet px-4 py-3">
          <Row align="center" justify="between" gap="sm" wrap>
            <Stack gap="xs">
              <Row align="center" gap="xs" wrap>
                <Badge variant="warning" size="sm">
                  {potTip.fitting ? "Try the larger pot" : "Check pot capacity"}
                </Badge>
                <span className="text-xs text-muted-foreground">
                  About {formatLiters(potTip.volMl)} at {formatCount(factor, 2)}
                  × — larger than your {potTip.tooSmall.name} (
                  {formatLiters(potTip.tooSmall.usableCapacityMl)}).
                </span>
              </Row>
              {potTip.fitting ? (
                <span className="text-xs text-muted-foreground">
                  {potTip.fitting.name} holds{" "}
                  {formatLiters(potTip.fitting.usableCapacityMl)} usable.
                </span>
              ) : null}
            </Stack>
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              ~{formatLiters(potTip.volMl)}
            </span>
          </Row>
        </div>
      ) : null}

      {latest ? (
        <div className="rounded-sheet border border-border bg-sheet px-4 py-3">
          <Stack gap="xs">
            <Row align="center" justify="between" gap="sm" wrap>
              <Eyebrow>Last time · {formatDateSpan(latest.date, null)}</Eyebrow>
              <span className="font-mono text-xs text-muted-foreground tabular-nums">
                {[
                  `${formatCount(latest.scale, 2)}×`,
                  latestYield,
                  latestContainers,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </Row>
            {latest.cookNote ? (
              <p className="m-0 font-editorial text-sm text-foreground">
                “{latest.cookNote}”
              </p>
            ) : null}
            {scaleDiffers || older.length > 0 ? (
              <Row align="center" gap="sm" wrap className="pt-1">
                {scaleDiffers ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onFactorChange(latest.scale)}
                  >
                    Use {formatCount(latest.scale, 2)}× scale
                  </Button>
                ) : null}
                {older.length > 0 ? (
                  <Disclosure
                    summary={`Previous cooks (${cooks.length})`}
                    className="flex-1 text-xs"
                  >
                    <Stack gap="xs" className="border-t border-border pt-2">
                      {cooks.map((cook) => {
                        const grams =
                          cook.actualYieldGrams ?? cook.estimatedYieldGrams;
                        return (
                          <Row
                            key={cook.mealRecipeId}
                            align="center"
                            justify="between"
                            gap="sm"
                            wrap
                          >
                            <span className="text-xs text-muted-foreground">
                              <strong className="font-medium text-foreground">
                                {formatDateSpan(cook.date, null)}
                              </strong>{" "}
                              · {formatCount(cook.scale, 2)}×
                              {cook.cookNote ? ` · “${cook.cookNote}”` : ""}
                            </span>
                            {grams != null ? (
                              <span className="font-mono text-xs text-foreground tabular-nums">
                                {formatCount(grams, 0)} g
                              </span>
                            ) : null}
                          </Row>
                        );
                      })}
                    </Stack>
                  </Disclosure>
                ) : null}
              </Row>
            ) : null}
          </Stack>
        </div>
      ) : null}
    </Stack>
  );
}
