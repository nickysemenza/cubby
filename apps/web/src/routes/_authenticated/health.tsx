import { createFileRoute } from "@tanstack/react-router";

import { Page } from "~/entity/page/page";
import { NutritionTrend } from "~/features/coaching/nutrition-trend";
import { HealthArchive } from "~/features/health/health-archive";
import { pageTitle } from "~/lib/page-title";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "~/ui/primitives/tabs";

export const Route = createFileRoute("/_authenticated/health")({
  component: HealthPage,
  head: () => ({ meta: [{ title: pageTitle("Health") }] }),
});
function HealthPage() {
  return (
    <Page variant="list" layout="contained" title="Health">
      <Tabs defaultValue="measurements">
        <TabsList variant="line" aria-label="Health">
          <TabsTrigger value="measurements">Measurements</TabsTrigger>
          <TabsTrigger value="coaching">Nutrition trends</TabsTrigger>
        </TabsList>
        <TabsContent value="measurements">
          <HealthArchive />
        </TabsContent>
        <TabsContent value="coaching">
          <NutritionTrend />
        </TabsContent>
      </Tabs>
    </Page>
  );
}
