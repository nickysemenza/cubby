import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { location } from "~/integrations/tanstack-query/generated/domains/location.gen";
import { EmptyState } from "~/ui/feedback/empty-state";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { useHydrated } from "~/ui/hooks/use-hydrated";
import { Section } from "~/ui/layout/section";
import { CurrencyValue } from "~/ui/values/currency-value";

import { HomeLedgerLine, HomeList, HomeRowsLoading } from "./home-list";

/**
 * Where pantry value is stored: the top locations by persisted direct
 * valuation. Tree structure, inventory relations, products and images stay
 * off this path; the strip shows the total from the same read.
 */
export function usePantryValue() {
  return useQuery(location.valuationSummary.queryOptions());
}

export function HomePantry() {
  const valuation = usePantryValue();
  const locations = valuation.data?.locations ?? [];
  // A prefetch can resolve before hydration; the first client render must match
  // the server's loading rows.
  const hydrated = useHydrated();
  return (
    <Section
      title="Pantry by location"
      headingAs="h2"
      ruled
      actions={<Link to="/inventory">Inventory</Link>}
    >
      {valuation.isError ? (
        <ErrorDisplay
          error={valuation.error}
          title="pantry value"
          onRetry={() => void valuation.refetch()}
          className="mt-2"
        />
      ) : !hydrated || valuation.data === undefined ? (
        <HomeRowsLoading label="Loading pantry value" />
      ) : locations.length === 0 ? (
        <EmptyState size="inline" className="mt-2">
          Add inventory to see where its value lives.
        </EmptyState>
      ) : (
        <HomeList label="Pantry value by location">
          {locations.map((item) => (
            <HomeLedgerLine
              key={item.id}
              name={
                <EntityRefLink
                  entity="location"
                  id={item.id}
                  name={item.name}
                />
              }
              figure={
                <CurrencyValue
                  value={item.value}
                  tone={false}
                  className="font-mono text-foreground"
                />
              }
            />
          ))}
        </HomeList>
      )}
    </Section>
  );
}
