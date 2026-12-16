import { createFileRoute } from "@tanstack/react-router";

import { NutritionTrend } from "~/domains/coaching/ui/nutrition-trend";
import { HealthArchive } from "~/domains/health/ui/health-archive";
import { Page } from "~/entity/page/page";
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
