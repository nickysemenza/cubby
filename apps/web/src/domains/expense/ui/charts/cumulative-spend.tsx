import type { ExpenseCumulativePoint } from "@cubby/schemas/project";
import { useMemo } from "react";

import { monthLabel } from "~/domains/project/ui/project-formatting";
import { SpendTrend } from "~/ui/data-ink/kit";
import { Visualization } from "~/ui/data-ink/visualization";
import { TrendIcon } from "~/ui/icons/trend.gen";

/**
 * Monthly cumulative net spend — the analytics-view lens over
 * `expense.analytics`'s `cumulative` aggregate (a running sum the server
 * already computed over `monthly`).
 */
export function CumulativeSpend({
  cumulative,
}: {
  cumulative: ExpenseCumulativePoint[];
}) {
  const points = useMemo(
    () =>
      cumulative.map((p) => ({ x: monthLabel(p.month), y: p.cumulativeNet })),
    [cumulative],
  );

  if (points.length === 0) {
    return (
      <Visualization
        state={{ status: "empty" }}
        icon={TrendIcon}
        message="No dated expense data."
      />
    );
  }

  const ys = points.map((p) => p.y);
  const minY = Math.min(0, ...ys);
  const maxY = Math.max(0, ...ys);

  return (
    <SpendTrend
      data={[{ id: "Cumulative net", color: "var(--chart-1)", data: points }]}
      yMin={minY < 0 ? minY * 1.1 : 0}
      yMax={Math.max(maxY * 1.1, 10)}
      rows={[...cumulative].reverse().map((p) => ({
        key: p.month,
        label: monthLabel(p.month),
        value: p.cumulativeNet,
        color: p.cumulativeNet < 0 ? "var(--chart-negative)" : "var(--chart-1)",
      }))}
      rowsLabel="Cumulative net spend by month"
      total={null}
    />
  );
}
