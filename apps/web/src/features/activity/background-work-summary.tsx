import type { BackgroundWork } from "@cubby/schemas/kernel/background-work";
import { useState } from "react";

import { formatCount } from "~/lib/number-format";
import { RankedBarBreakdown } from "~/ui/charts/kit";
import { Section } from "~/ui/layout/section";
import { Button } from "~/ui/primitives/button";

const DIMENSIONS = ["reason", "work"] as const;
const DIMENSION_LABELS = { reason: "Reason", work: "Work" };

type Dimension = (typeof DIMENSIONS)[number];
type WorkGroup = BackgroundWork["groups"][number];

export type BackgroundWorkFilter = { dimension: Dimension; value: string };

function dimensionValue(group: WorkGroup, dimension: Dimension) {
  return dimension === "reason" ? group.reason : group.label;
}

export function workGroupMatchesFilter(
  group: WorkGroup,
  filter: BackgroundWorkFilter | null,
) {
  return (
    filter === null || dimensionValue(group, filter.dimension) === filter.value
  );
}

export function BackgroundWorkSummary({
  groups,
  total,
  filter,
  onFilterChange,
}: {
  groups: readonly WorkGroup[];
  /** Every pending item in the snapshot, whatever the filter matches. */
  total: number;
  filter: BackgroundWorkFilter | null;
  onFilterChange: (filter: BackgroundWorkFilter | null) => void;
}) {
  const [dimension, setDimension] = useState<Dimension>("reason");
  const totals = new Map<string, number>();
  for (const group of groups) {
    const label = dimensionValue(group, dimension);
    totals.set(label, (totals.get(label) ?? 0) + group.count);
  }
  const data = [...totals].map(([label, count]) => ({ label, count }));
  const selected = filter?.dimension === dimension ? filter.value : undefined;

  if (data.length === 0 && !filter) return null;

  return (
    <Section
      headingAs="h2"
      title="Work breakdown"
      count={formatCount(total)}
      actions={
        <>
          {filter ? (
            <>
              <span className="min-w-0 text-sm text-muted-foreground">
                {DIMENSION_LABELS[filter.dimension]} · {filter.value}
              </span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => onFilterChange(null)}
              >
                Clear filter
              </Button>
            </>
          ) : null}
          <fieldset className="flex items-center gap-1">
            <legend className="sr-only">Breakdown by</legend>
            {DIMENSIONS.map((option) => (
              <Button
                key={option}
                type="button"
                size="sm"
                variant={dimension === option ? "secondary" : "ghost"}
                aria-pressed={dimension === option}
                onClick={() => setDimension(option)}
              >
                {DIMENSION_LABELS[option]}
              </Button>
            ))}
          </fieldset>
        </>
      }
    >
      {/* Bounded so each bar stays beside its label on a wide pane. */}
      <div className="max-h-64 max-w-2xl overflow-y-auto py-0.5">
        <RankedBarBreakdown
          layout="compact"
          data={data}
          labelKey="label"
          valueKey="count"
          topN={data.length}
          color={({ label }) =>
            label === selected ? "var(--primary)" : "var(--muted-foreground)"
          }
          formatValue={formatCount}
          summary="All work items by the selected dimension"
          selectedKey={selected}
          emptyTitle="No work items"
          onClick={({ label }) =>
            onFilterChange(
              label === selected ? null : { dimension, value: label },
            )
          }
        />
      </div>
    </Section>
  );
}
