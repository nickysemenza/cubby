import { useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { location } from "~/integrations/tanstack-query/generated/domains/location.gen";
import { CHART_PALETTE_VARS } from "~/lib/chart-theme";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { ChartSwatch } from "~/ui/data-ink/chart-card";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import { WaffleChart, type WaffleSegment } from "~/ui/data-ink/waffle-chart";
import { EmptyState } from "~/ui/primitives/empty-state";
import { QuerySection } from "~/ui/primitives/query-section";
import { Panel } from "~/ui/surfaces/panel";

import { HomeRowsLoading, TodaySection } from "./home-list";

/**
 * Where inventory value is stored: the top locations by persisted direct
 * valuation. Tree structure, inventory relations, products and images stay
 * off this path.
 */
function usePantryValue() {
  return useSuspenseQuery(location.valuationSummary.queryOptions());
}

export function HomePantry() {
  return (
    <TodaySection
      id="today-inventory"
      title="Inventory by location"
      domain="pantry"
      action={<Link to="/inventory">Inventory</Link>}
    >
      <Panel tone="default" flush className="overflow-hidden">
        <QuerySection
          title="inventory value"
          fallback={
            <div className="px-3">
              <HomeRowsLoading label="Loading inventory value" />
            </div>
          }
        >
          <PantryLocations />
        </QuerySection>
      </Panel>
    </TodaySection>
  );
}

/**
 * Each location's recorded value on one ruled line: the location, a pure CSS
 * bar scaled to the largest location, its share of the whole and the value.
 * The bar narrows with the sheet so the name keeps its room on phones.
 */
function PantryLocations() {
  const { locations, total } = usePantryValue().data;
  if (locations.length === 0)
    return (
      <EmptyState size="inline" className="p-3">
        Add inventory to see where its value lives.
      </EmptyState>
    );
  const largest = Math.max(1, ...locations.map((item) => item.value));
  const shown = locations.reduce((sum, item) => sum + item.value, 0);
  // The read returns the top locations only; say so, so the shares (which
  // are of the whole recorded value) never look like they should sum to 100.
  const partial = total > 0 && shown < total;
  const topLocations = locations.slice(0, 4);
  const topSum = topLocations.reduce((acc, item) => acc + item.value, 0);
  const otherValue = Math.max(0, total - topSum);
  const waffleSegments: WaffleSegment[] =
    total > 0
      ? [
          ...topLocations.map((item, index) => {
            const share = Math.round((item.value / total) * 100);
            return {
              key: item.id,
              label: item.name,
              value: item.value,
              detail: `${formatCurrency(item.value)} · ${share}%`,
              color:
                CHART_PALETTE_VARS[index % CHART_PALETTE_VARS.length] ??
                "var(--chart-1)",
            };
          }),
          ...(otherValue > 0 && (locations.length > 4 || partial)
            ? [
                {
                  key: "other-locations",
                  label: "Other locations",
                  value: otherValue,
                  detail: `${formatCurrency(otherValue)} · ${Math.round((otherValue / total) * 100)}%`,
                  color: "var(--fill-3)",
                },
              ]
            : []),
        ].filter((seg) => seg.value > 0)
      : [];
  return (
    <div className="@container/pantry">
      {waffleSegments.length >= 2 ? (
        <div className="border-b border-hairline-soft px-3.5 py-3">
          <WaffleChart
            segments={waffleSegments}
            total={total}
            ariaLabel="Inventory value distribution across top locations"
          />
        </div>
      ) : null}
      <ul aria-label="Inventory value by location">
        {locations.map((item, index) => {
          const share = total > 0 ? item.value / total : 0;
          const percent = Math.round(share * 100);
          const color =
            CHART_PALETTE_VARS[index % CHART_PALETTE_VARS.length] ??
            "var(--domain-pantry)";
          return (
            <li
              key={item.id}
              className="flex min-h-(--table-row-height) min-w-0 items-center gap-2.5 border-b border-hairline-soft px-3.5 py-1 text-sm max-md:min-h-11"
            >
              <ChartSwatch color={color} />
              <span className="flex min-w-0 flex-1">
                <EntityRefLink
                  entity="location"
                  id={item.id}
                  name={item.name}
                  className="min-w-0"
                />
              </span>
              <span
                className="flex shrink-0 items-center gap-1.5"
                title={`${percent}% of recorded inventory value`}
              >
                <span
                  aria-hidden="true"
                  className="h-1.5 w-10 overflow-hidden rounded-full bg-well @min-[22rem]/pantry:w-16 @min-[28rem]/pantry:w-24"
                >
                  <span
                    className="block h-full rounded-full"
                    style={{
                      width: `${Math.max(2, (item.value / largest) * 100)}%`,
                      backgroundColor: color,
                    }}
                  />
                </span>
                <span className="w-8 text-right font-mono text-2xs text-muted-foreground tabular-nums">
                  {percent}%
                </span>
              </span>
              <CurrencyValue
                value={item.value}
                tone={false}
                className="min-w-16 shrink-0 text-right font-mono text-foreground"
              />
            </li>
          );
        })}
      </ul>
      <p className="flex items-center justify-between gap-3 bg-well px-3.5 py-2 text-xs text-muted-foreground">
        <span className="min-w-0">
          Recorded value on hand
          {partial ? (
            <span>
              {" "}
              · top {formatCount(locations.length)} hold{" "}
              {Math.round((shown / total) * 100)}%
            </span>
          ) : null}
        </span>
        <span className="shrink-0 font-mono text-sm font-normal text-foreground-strong tabular-nums">
          {formatCurrency(total)}
        </span>
      </p>
    </div>
  );
}
