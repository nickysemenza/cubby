import type { RecipeYield } from "@cubby/schemas/recipe-shared";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { product as productOperations } from "~/integrations/tanstack-query/generated/domains/product.gen";
import { recipe as recipeOperations } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { formatDateSpan } from "~/lib/date-span";
import { formatCount } from "~/lib/number-format";
import { formatYieldContainersLabel } from "~/lib/preparation-yield";
import { safeConvertAmount } from "~/lib/recipe-costing";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { Alert, AlertDescription, AlertTitle } from "~/ui/primitives/alert";
import { Button } from "~/ui/primitives/button";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

const scaledYieldVolumeMl = (
  recipeYield: RecipeYield | null | undefined,
  factor: number,
): { lower: number; upper: number } | null => {
  if (!recipeYield || !Number.isFinite(factor) || factor <= 0) return null;
  const candidates = [recipeYield, ...(recipeYield.equivalents ?? [])];
  for (const candidate of candidates) {
    const ml = safeConvertAmount(candidate, [], "volume");
    if (ml.isOk() && ml.value.value > 0) {
      return {
        lower: ml.value.value * factor,
        upper: (ml.value.upper_value ?? ml.value.value) * factor,
      };
    }
  }
  return null;
};

const formatLiters = (ml: number): string =>
  ml >= 1000 ? `${formatCount(ml / 1000, 1)} L` : `${Math.round(ml)} mL`;

/**
 * Quiet pre-cook strip above the recipe's views:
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
    const largestTooSmall = vessels.findLast(
      (v) => v.usableCapacityMl < volMl.upper,
    );
    if (!largestTooSmall) return null;
    const fitting =
      vessels.find((v) => v.usableCapacityMl >= volMl.upper) ?? null;
    return {
      volMl,
      tooSmall: largestTooSmall,
      fitting,
    };
  }, [equipmentQuery.data, factor, recipeYield]);

  const failed = [
    { label: "cook history", query: previousQuery },
    { label: "kitchen equipment", query: equipmentQuery },
  ].filter(({ query }) => enabled && query.isLoadingError);
  if (!latest && !potTip && failed.length === 0) return null;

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
      {failed.map(({ label, query }) => (
        <Alert key={label} variant="warning">
          <AlertDescription>
            Couldn’t load {label}.{" "}
            <Button
              type="button"
              size="xs"
              variant="link"
              onClick={() => void query.refetch()}
            >
              Retry {label}
            </Button>
          </AlertDescription>
        </Alert>
      ))}
      {potTip ? (
        <Alert variant="warning">
          <AlertTitle>
            {potTip.fitting ? "Try the larger pot" : "Check pot capacity"}
          </AlertTitle>
          <AlertDescription>
            About {formatLiters(potTip.volMl.lower)}
            {potTip.volMl.upper > potTip.volMl.lower
              ? `–${formatLiters(potTip.volMl.upper)}`
              : ""}{" "}
            at {formatCount(factor, 2)}×. {potTip.tooSmall.name} holds{" "}
            {formatLiters(potTip.tooSmall.usableCapacityMl)}
            {potTip.fitting
              ? `; ${potTip.fitting.name} holds ${formatLiters(potTip.fitting.usableCapacityMl)}`
              : ""}
            .
          </AlertDescription>
        </Alert>
      ) : null}

      {latest ? (
        <Stack gap="xs">
          <Row align="center" gap="sm" wrap className="text-sm">
            <span className="text-muted-foreground">
              Last time {formatDateSpan(latest.date, null)} ·{" "}
              <span className="font-mono text-foreground tabular-nums">
                {[
                  `${formatCount(latest.scale, 2)}×`,
                  latestYield,
                  latestContainers,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </span>
            {scaleDiffers ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => onFactorChange(latest.scale)}
              >
                Use {formatCount(latest.scale, 2)}×
              </Button>
            ) : null}
          </Row>
          {latest.cookNote ? (
            <p className="m-0 font-editorial text-sm text-foreground">
              “{latest.cookNote}”
            </p>
          ) : null}
          {older.length > 0 ? (
            <Disclosure
              keepFolded
              summary={countLabel(older.length, "earlier cook")}
              className="text-sm"
            >
              <RecordList aria-label="Earlier cooks">
                {older.map((cook) => {
                  const grams =
                    cook.actualYieldGrams ?? cook.estimatedYieldGrams;
                  return (
                    <RecordRow
                      key={cook.mealRecipeId}
                      primary={`${formatDateSpan(cook.date, null)} · ${formatCount(cook.scale, 2)}×`}
                      secondary={cook.cookNote ? `“${cook.cookNote}”` : null}
                      trailing={
                        grams != null ? `${formatCount(grams, 0)} g` : null
                      }
                    />
                  );
                })}
              </RecordList>
            </Disclosure>
          ) : null}
        </Stack>
      ) : null}
    </Stack>
  );
}
