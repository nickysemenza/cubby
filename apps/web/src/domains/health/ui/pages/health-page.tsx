import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useState } from "react";

import { NutritionTrend } from "~/domains/coaching/ui/nutrition-trend";
import { HealthArchive } from "~/domains/health/ui/health-archive";
import { HealthSleepTrends } from "~/domains/health/ui/health-sleep-trends";
import { Page } from "~/entity/page/page";
import { health } from "~/integrations/tanstack-query/generated/domains/health.gen";
import { Picker } from "~/ui/forms/picker";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "~/ui/primitives/tabs";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

const route = getRouteApi("/_authenticated/health");

export function HealthPage() {
  const search = route.useSearch();
  const navigate = route.useNavigate();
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
