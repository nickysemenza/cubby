import type { CookbookShortcode } from "@cubby/schemas/identifiers";
import { useState } from "react";

import { IngredientUsagePanel } from "~/domains/ingredient/ui/ingredient-usage-panel";
import { CookbookSelect } from "~/domains/recipe/ui/cookbook-select";
import IngredientNetwork from "~/domains/recipe/ui/ingredient-network";
import { Page } from "~/entity/page/page";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Grid } from "~/ui/surfaces/grid";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { RecipeCoverage } from "./recipe-coverage";

/** How complete the household's recipes are and how they use their
 * ingredients. */
function RecipeInsights() {
  return (
    <Stack gap="md">
      <RecipeCoverage />
      <Grid cols="pair" gap="md">
        <Section
          headingAs="h2"
          title="Ingredient co-occurrence"
          caption="Ingredients that appear in the same recipes; larger nodes are used more."
        >
          <IngredientNetwork />
        </Section>
        <Section
          headingAs="h2"
          title="Ingredients by recipe"
          caption="How many recipes use each ingredient, optionally within one cookbook."
        >
          <IngredientUsageSection />
        </Section>
      </Grid>
    </Stack>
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

export function RecipeInsightsPage() {
  return (
    <Page variant="list" title="Recipe insights" layout="full">
      <RecipeInsights />
    </Page>
  );
}
