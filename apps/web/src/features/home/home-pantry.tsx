import { useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { location } from "~/integrations/tanstack-query/generated/domains/location.gen";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import { EmptyState } from "~/ui/primitives/empty-state";
import { QuerySection } from "~/ui/primitives/query-section";
import { SunroomSheet } from "~/ui/surfaces/sunroom";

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
      action={<Link to="/inventory">Inventory</Link>}
    >
      <SunroomSheet className="overflow-hidden">
        <QuerySection
          title="inventory value"
          fallback={<HomeRowsLoading label="Loading inventory value" />}
        >
          <PantryLocations />
        </QuerySection>
      </SunroomSheet>
    </TodaySection>
  );
}

/** Each location's recorded value as a pure CSS share-of-total bar. */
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
  return (
    <>
      {partial ? (
        <p className="border-b border-hairline-soft px-3 py-1.5 text-xs text-muted-foreground">
          Top {formatCount(locations.length)} locations ·{" "}
          {Math.round((shown / total) * 100)}% of recorded value
        </p>
      ) : null}
      <ul aria-label="Inventory value by location">
        {locations.map((item) => {
          const share = total > 0 ? item.value / total : 0;
          return (
            <li
              key={item.id}
              className="border-b border-hairline-soft px-3 py-2 last:border-b-0"
            >
              <div className="flex min-w-0 items-center justify-between gap-3 text-sm">
                <EntityRefLink
                  entity="location"
                  id={item.id}
                  name={item.name}
                  className="min-w-0"
                />
                <CurrencyValue
                  value={item.value}
                  tone={false}
                  className="shrink-0 font-mono text-foreground"
                />
              </div>
              <div
                className="mt-1.5 flex items-center gap-2"
                title={`${Math.round(share * 100)}% of recorded inventory value`}
              >
                <span
                  aria-hidden="true"
                  className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-well"
                >
                  <span
                    className="block h-full rounded-full bg-domain-pantry"
                    style={{
                      width: `${Math.max(2, (item.value / largest) * 100)}%`,
                    }}
                  />
                </span>
                <span className="w-9 shrink-0 text-right font-mono text-2xs text-muted-foreground tabular-nums">
                  {Math.round(share * 100)}%
                </span>
              </div>
            </li>
          );
        })}
      </ul>
      <p className="flex items-center justify-between gap-3 border-t border-hairline-soft bg-well px-3 py-2 text-xs text-muted-foreground">
        <span>Recorded value on hand</span>
        <span className="font-mono text-sm font-normal text-foreground tabular-nums">
          {formatCurrency(total)}
        </span>
      </p>
    </>
  );
}
