import { HierarchySunburst } from "~/domains/product-category/ui/hierarchy-view";
import { Page } from "~/entity/page/page";
import { Visualization } from "~/ui/data-ink/visualization";
import { QuerySection } from "~/ui/primitives/query-section";
import { Grid } from "~/ui/surfaces/grid";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { LocationCategoryMatrix } from "./location-category-matrix";
import { StockCohorts } from "./stock-cohorts";

/**
 * What the household holds: a stock summary by month added, then two fans
 * (products per category and owned items per location). Each top branch
 * takes its own hue, and a legend names every hue with its count.
 */
function InventoryInsights() {
  return (
    <Stack gap="md">
      <StockCohorts />
      <Grid cols="pair" gap="md">
        <Section
          headingAs="h2"
          className="rounded-sheet border border-border bg-sheet px-3 py-3"
          title="Products by category"
          caption="Includes products in subcategories."
        >
          {/* The category tree reads entity metadata; its own boundary keeps
            that read from holding back the page's headings. */}
          <QuerySection
            title="product categories"
            fallback={
              <Visualization state={{ status: "loading" }} height={240} />
            }
          >
            <HierarchySunburst entity="productCategory" />
          </QuerySection>
        </Section>
        <Section
          headingAs="h2"
          className="rounded-sheet border border-border bg-sheet px-3 py-3"
          title="Inventory by location"
          caption="Includes items stored in nested locations."
        >
          <QuerySection
            title="locations"
            fallback={
              <Visualization state={{ status: "loading" }} height={240} />
            }
          >
            <HierarchySunburst entity="location" />
          </QuerySection>
        </Section>
      </Grid>
      <LocationCategoryMatrix />
    </Stack>
  );
}

export function InventoryInsightsPage() {
  return (
    <Page variant="list" title="Inventory insights" layout="full">
      <InventoryInsights />
    </Page>
  );
}
