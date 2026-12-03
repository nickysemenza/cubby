import type { CookbookShortcode } from "@cubby/schemas/identifiers";
import { useState } from "react";

import { IngredientUsagePanel } from "~/features/ingredient/ingredient-usage-panel";
import { HierarchySunburst } from "~/features/product-category/hierarchy-view";
import { CookbookSelect } from "~/features/recipe/cookbook-select";
import IngredientNetwork from "~/features/recipe/ingredient-network";
import { QuerySection } from "~/ui/feedback/query-section";
import { Grid } from "~/ui/layout/grid";
import { Row } from "~/ui/layout/row";
import { Section } from "~/ui/layout/section";
import { Stack } from "~/ui/layout/stack";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Visualization } from "~/ui/visualizations/visualization";

/** Exploration-only visualizations of what the household holds and cooks. */
export function HouseholdInsights() {
  return (
    <Grid cols="pair" gap="md">
      <Section
        headingAs="h3"
        title="Which categories hold our products?"
        caption="Distribution across categories; expand counts for record links."
      >
        {/* The category tree reads entity metadata; its own boundary keeps
            that read from holding back the page's headings. */}
        <QuerySection
          title="product categories"
          fallback={
            <Visualization state={{ status: "loading" }} height={360} />
          }
        >
          <HierarchySunburst entity="productCategory" />
        </QuerySection>
      </Section>
      <Section
        headingAs="h3"
        title="Where is our inventory?"
        caption="How owned-item counts are distributed across your locations."
      >
        <HierarchySunburst entity="location" />
      </Section>
      <Section
        headingAs="h3"
        title="Which ingredients travel together?"
        caption="Ingredients that co-occur across recipes; larger nodes are used more."
      >
        <IngredientNetwork />
      </Section>
      <Section
        headingAs="h3"
        title="Which ingredients power our recipes?"
        caption="How many recipes use each ingredient; scope by cookbook."
      >
        <IngredientUsageSection />
      </Section>
    </Grid>
  );
}

function IngredientUsageSection() {
  const [cookbookId, setCookbookId] = useState<CookbookShortcode | undefined>();
  return (
    <Stack>
      {/* The picker reads cookbook metadata before it renders. */}
      <QuerySection
        title="the cookbook picker"
        fallback={
          <Row align="center" gap="sm" className="w-fit text-sm">
            <span className="text-muted-foreground">Cookbook</span>
            <Skeleton className="h-8 w-48" />
          </Row>
        }
      >
        <CookbookSelect value={cookbookId} onChange={setCookbookId} />
      </QuerySection>
      <IngredientUsagePanel cookbookId={cookbookId} limit={12} />
    </Stack>
  );
}
