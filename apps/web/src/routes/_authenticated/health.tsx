import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { z } from "zod";

import { NutritionTrend } from "~/domains/coaching/ui/nutrition-trend";
import { HealthArchive } from "~/domains/health/ui/health-archive";
import { HealthSleepTrends } from "~/domains/health/ui/health-sleep-trends";
import { Page } from "~/entity/page/page";
import { health } from "~/integrations/tanstack-query/generated/domains/health.gen";
import { pageTitle } from "~/lib/page-title";
import { Picker } from "~/ui/forms/picker";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "~/ui/primitives/tabs";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

const healthSearchSchema = z.object({
  tab: z.enum(["trends", "measurements", "coaching"]).optional(),
});

export const Route = createFileRoute("/_authenticated/health")({
  validateSearch: healthSearchSchema,
  component: HealthPage,
  head: () => ({ meta: [{ title: pageTitle("Health") }] }),
});

function HealthPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const [member, setMember] = useState<LedgerPartyShortcode | undefined>();

  const status = useQuery(health.status.queryOptions({ member }));
  const members = status.data?.members ?? [];
  const activeMemberId = member ?? status.data?.member;
  const activeTab = search.tab ?? "trends";

  return (
    <Page variant="list" layout="contained" title="Health">
      <Stack gap="sm" className="[scrollbar-gutter:stable]">
        {members.length > 1 ? (
          <Row align="center" gap="sm" className="flex-wrap">
            <Picker
              mode="segmented"
              compact
              label="Member"
              value={activeMemberId ?? ""}
              onValueChange={(val) =>
                val && setMember(val as LedgerPartyShortcode)
              }
              options={members.map((m) => ({ value: m.id, label: m.name }))}
            />
          </Row>
        ) : null}

        <Tabs
          value={activeTab}
          onValueChange={(value) =>
            void navigate({
              search: {
                tab:
                  value === "trends"
                    ? undefined
                    : (value as "measurements" | "coaching"),
              },
              replace: true,
            })
          }
        >
          <div className="max-w-full overflow-x-auto">
            <TabsList
              variant="line"
              aria-label="Health"
              className="min-w-full justify-start [&>[data-slot=tabs-trigger]]:flex-none [&>[data-slot=tabs-trigger]]:shrink-0"
            >
              <TabsTrigger value="trends">Sleep &amp; trends</TabsTrigger>
              <TabsTrigger value="measurements">Measurements</TabsTrigger>
              <TabsTrigger value="coaching">Nutrition trends</TabsTrigger>
            </TabsList>
          </div>
          <TabsContent value="trends" className="mt-4">
            <HealthSleepTrends member={member} hideMemberPicker />
          </TabsContent>
          <TabsContent value="measurements" className="mt-4">
            <HealthArchive member={member} hideMemberPicker />
          </TabsContent>
          <TabsContent value="coaching" className="mt-4">
            <NutritionTrend member={member} hideMemberPicker />
          </TabsContent>
        </Tabs>
      </Stack>
    </Page>
  );
}
