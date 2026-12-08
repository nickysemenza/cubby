import { HierarchySunburst } from "~/features/product-category/hierarchy-view";
import { Visualization } from "~/ui/data-ink/visualization";
import { QuerySection } from "~/ui/primitives/query-section";
import { Grid } from "~/ui/surfaces/grid";
import { Section } from "~/ui/surfaces/section";

/**
 * What the household holds, as two donuts: products per category and owned
 * items per location. Each top branch takes its own hue, and a legend names
 * every hue with its count.
 */
export function InventoryInsights() {
  return (
    <Grid cols="pair" gap="md">
      <Section
        headingAs="h2"
        title="Products by category"
        caption="Products in each category, counting every subcategory."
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
        headingAs="h2"
        title="Inventory by location"
        caption="Owned items in each location, counting everything stored inside it."
      >
        <HierarchySunburst entity="location" />
      </Section>
    </Grid>
  );
}
