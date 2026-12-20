import type { EChartsCoreOption } from "echarts/core";
import { useMemo } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  escapeTooltipHtml,
  orchardBaseOption,
  useChartTokens,
} from "~/lib/chart-theme";
import {
  formatCount,
  formatCurrency,
  formatPercent,
} from "~/lib/number-format";
import type { IngredientDataItem } from "~/lib/recipe-costing";
import { ChartCard, type ChartRowsDatum } from "~/ui/data-ink/chart-card";
import { EChart } from "~/ui/data-ink/echarts";
import { Visualization } from "~/ui/data-ink/visualization";
import { Disclosure } from "~/ui/surfaces/disclosure";

interface TreemapNode {
  name: string;
  /** The ingredient's public id — null for a sub-recipe row (nothing to link). */
  ingredientId: string | null;
  /** Unique per-row key (the recipeSectionIngredient row id). */
  rowKey: string;
  value: number; // Cost in dollars
  percentage: number;
  hasPrice: boolean;
  children?: TreemapNode[];
}

interface RecipeCostTreemapProps {
  ingredients: IngredientDataItem[];
  totalCost: number;
}

export default function RecipeCostTreemap({
  ingredients,
  totalCost,
}: RecipeCostTreemapProps) {
  const treemapData = useMemo(() => {
    const pricedItems: TreemapNode[] = [];
    const unpricedItems: TreemapNode[] = [];

    for (const ing of ingredients) {
      const name =
        ing.type === "ingredient"
          ? ing.ingredient.name
          : ing.type === "recipe"
            ? ing.recipe.name
            : "Unknown";

      const ingredientId = ing.type === "ingredient" ? ing.ingredient.id : null;
      const rowKey = ing.id;

      const priceResult = ing.priceInfo?.price;
      if (priceResult?.isOk() && priceResult.value.value > 0) {
        const cost = priceResult.value.value;
        pricedItems.push({
          name,
          ingredientId,
          rowKey,
          value: cost,
          percentage: totalCost > 0 ? (cost / totalCost) * 100 : 0,
          hasPrice: true,
        });
      } else {
        unpricedItems.push({
          name,
          ingredientId,
          rowKey,
          value: 0,
          percentage: 0,
          hasPrice: false,
        });
      }
    }

    pricedItems.sort((a, b) => b.value - a.value);

    return {
      name: "Recipe Cost",
      value: 0,
      ingredientId: null,
      rowKey: "recipe-cost",
      percentage: 100,
      hasPrice: true,
      children: [...pricedItems, ...unpricedItems],
    };
  }, [ingredients, totalCost]);

  if (
    treemapData.children?.length === 0 ||
    treemapData.children?.every((c) => !c.hasPrice)
  ) {
    return (
      <Visualization
        state={{ status: "empty" }}
        message="No cost data available"
        subMessage="Add pricing to ingredients to see cost breakdown"
        height={300}
      />
    );
  }

  return <Treemap data={treemapData} totalCost={totalCost} />;
}

function Treemap({
  data,
  totalCost,
}: {
  data: TreemapNode;
  totalCost: number;
}) {
  const tokens = useChartTokens();
  const totalItems = data.children?.length ?? 0;
  const pricedItems = useMemo(
    () => (data.children ?? []).filter((node) => node.hasPrice),
    [data],
  );
  const unpricedCount = totalItems - pricedItems.length;

  const option = useMemo((): EChartsCoreOption => {
    const tileFill = tokens.resolveColor("var(--chart-seq-5)");
    return {
      ...orchardBaseOption(tokens),
      tooltip: {
        ...orchardBaseOption(tokens).tooltip,
        trigger: "item",
        formatter: (params: unknown) => {
          const raw = (
            params as {
              data?: { label?: string; value?: number; percentage?: number };
            }
          )?.data;
          if (!raw?.label) return "";
          const pct = formatPercent((raw.percentage ?? 0) / 100, {
            maximumFractionDigits: 1,
          });
          return `${escapeTooltipHtml(raw.label)}: <strong style="font-family:var(--font-mono);font-weight:400;font-variant-numeric:tabular-nums;">${escapeTooltipHtml(formatCurrency(raw.value ?? 0))}</strong> (${escapeTooltipHtml(pct)})`;
        },
      },
      series: [
        {
          type: "treemap",
          roam: false,
          nodeClick: false,
          breadcrumb: { show: false },
          left: 4,
          right: 4,
          top: 4,
          bottom: 4,
          itemStyle: {
            borderColor: tokens.border,
            borderWidth: 1,
            gapWidth: 2,
          },
          label: {
            show: true,
            color: tokens.background,
            fontFamily: tokens.fontSans,
            fontSize: 11,
            formatter: (params: unknown) => {
              const raw = (params as { data?: { label?: string } })?.data;
              return raw?.label ?? "";
            },
          },
          // Key each tile by unique `rowKey` (`id`), preserving display text in `label`
          // so duplicate ingredient names across sections never collide.
          data: pricedItems.map((node) => ({
            id: node.rowKey,
            name: node.rowKey,
            label: node.name,
            value: node.value,
            percentage: node.percentage,
            itemStyle: { color: tileFill },
          })),
        },
      ],
    };
  }, [tokens, pricedItems]);

  const rows = useMemo<ChartRowsDatum[]>(
    () =>
      pricedItems.map((node) => ({
        key: node.rowKey,
        label: node.ingredientId ? (
          <EntityRefLink
            entity="ingredient"
            id={node.ingredientId}
            name={node.name}
            bare
          />
        ) : (
          node.name
        ),
        value: node.value,
        color: "var(--chart-seq-5)",
        detail: formatPercent(node.percentage / 100, {
          maximumFractionDigits: 1,
        }),
      })),
    [pricedItems],
  );

  return (
    <ChartCard
      rows={rows}
      rowsLabel="Recipe cost by ingredient"
      total={totalCost}
      meta={
        <>
          {formatCount(pricedItems.length)} of {formatCount(totalItems)}{" "}
          ingredients priced · {formatCurrency(totalCost)} total
          {unpricedCount > 0
            ? ` · ${formatCount(unpricedCount)} unpriced excluded from tile areas`
            : ""}
        </>
      }
      footer={
        <Disclosure
          summary="Ingredient costs and links"
          className="border-t border-border p-2"
        >
          <ul className="max-h-64 overflow-auto py-2 text-xs">
            {data.children?.map((node) => (
              <li
                key={node.rowKey}
                className="flex min-h-11 items-center justify-between gap-2 sm:min-h-0"
              >
                {node.ingredientId ? (
                  <EntityRefLink
                    entity="ingredient"
                    id={node.ingredientId}
                    name={node.name}
                    bare
                  />
                ) : (
                  <span>{node.name}</span>
                )}
                <span className="font-mono">
                  {node.hasPrice ? formatCurrency(node.value) : "Unpriced"}
                </span>
              </li>
            ))}
          </ul>
        </Disclosure>
      }
    >
      <div style={{ height: 300 }}>
        <EChart
          option={option}
          ariaLabel="Recipe cost by ingredient. Unpriced ingredients are listed separately and excluded from tile areas."
          ariaDescription={`Treemap of ${formatCount(pricedItems.length)} priced ingredients totaling ${formatCurrency(totalCost)}. Use arrow keys to step through priced ingredients by cost, or expand Ingredient costs and links below.`}
          keyboardNavigation={
            pricedItems.length > 0
              ? {
                  bucketCount: pricedItems.length,
                  label: "Priced recipe ingredients by cost",
                  describeBucket: (index) => {
                    const item = pricedItems[index];
                    if (!item) return "";
                    const pct = formatPercent(item.percentage / 100, {
                      maximumFractionDigits: 1,
                    });
                    return `${item.name}: ${formatCurrency(item.value)} (${pct})`;
                  },
                }
              : undefined
          }
        />
      </div>
    </ChartCard>
  );
}
