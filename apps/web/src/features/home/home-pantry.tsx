import { useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { location } from "~/integrations/tanstack-query/generated/domains/location.gen";
import { EmptyState } from "~/ui/feedback/empty-state";
import { QuerySection } from "~/ui/feedback/query-section";
import { Section } from "~/ui/layout/section";
import { CurrencyValue } from "~/ui/values/currency-value";

import { HomeLedgerLine, HomeList, HomeRowsLoading } from "./home-list";

/**
 * Where pantry value is stored: the top locations by persisted direct
 * valuation. Tree structure, inventory relations, products and images stay
 * off this path; the strip shows the total from the same read.
 */
export function usePantryValue() {
  return useSuspenseQuery(location.valuationSummary.queryOptions());
}

export function HomePantry() {
  return (
    <Section
      title="Inventory by location"
      headingAs="h2"
      ruled
      actions={<Link to="/inventory">Inventory</Link>}
    >
      <QuerySection
        title="pantry value"
        fallback={<HomeRowsLoading label="Loading pantry value" />}
      >
        <PantryLocations />
      </QuerySection>
    </Section>
  );
}

function PantryLocations() {
  const { locations } = usePantryValue().data;
  if (locations.length === 0)
    return (
      <EmptyState size="inline" className="mt-2">
        Add inventory to see where its value lives.
      </EmptyState>
    );
  return (
    <HomeList label="Inventory value by location">
      {locations.map((item) => (
        <HomeLedgerLine
          key={item.id}
          name={
            <EntityRefLink entity="location" id={item.id} name={item.name} />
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
  );
}
