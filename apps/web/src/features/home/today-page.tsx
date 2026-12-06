import { Link } from "@tanstack/react-router";
import { lazy, Suspense } from "react";

import { createActionFor } from "~/entity/actions/action-items";
import { CreateDialogAction } from "~/entity/editing/create-dialog-action";
import { captureRequest } from "~/entity/editing/editor-requests";
import { QuickActionsMenu } from "~/entity/navigation/quick-actions-menu";
import { Page } from "~/entity/page/page";
import { TodayNutrition } from "~/features/meal/daily-nutrition";
import { formatCalendarDay } from "~/lib/date-format";
import { QuerySection } from "~/ui/feedback/query-section";
import { VisibleContent } from "~/ui/hooks/visible-content";
import { PageHeader } from "~/ui/layout/page-header";
import { Section } from "~/ui/layout/section";
import { Button } from "~/ui/primitives/button";

import { Arriving } from "./arriving";
import { CubbyHandled } from "./cubby-handled";
import type { HomeAsOfWindow } from "./home-as-of-window";
import { HomeKeyNumbers } from "./home-key-numbers";
import { HomeCard, HomeRowsLoading } from "./home-list";
import { HomeMoney } from "./home-money";
import { HomePantry } from "./home-pantry";
import { TodayAttention } from "./house-card";
import { HouseholdVitals } from "./household-vitals";
import { TodayMeals } from "./meals-card";
import { NeedsYouDigest } from "./needs-you";
import { PinnedViews } from "./pinned-views";
import { RecentActivityFeed } from "./recent-activity-feed";
import { WhereIsMyUpdate } from "./where-is-my-update";
import { WorkStatusLine } from "./work-status-line";

const EntityCount = lazy(() => import("./entitycount"));

const LOG_MEAL = createActionFor("meal");
const NEW_TASK = createActionFor("task");

/**
 * Today: white cards on the page canvas. The household's one-sentence pulse
 * sits under the date and its upkeep vitals run in one hairline row above
 * the cards. Needs you leads the main column, then key numbers, what Cubby
 * handled and what is arriving; Coming up and the household context fill the
 * second column from 1000px of pane, and below that it follows the first.
 */
export function TodayPage({ asOf }: { asOf: HomeAsOfWindow }) {
  return (
    <Page variant="bare" layout="contained" canvas>
      <PageHeader
        layout="stacked"
        // The loader's household-local day, so SSR and hydration print one title.
        title={formatCalendarDay(asOf.meals.from, "weekdayLongMonthDay")}
        description={<WorkStatusLine />}
        actions={
          <>
            {LOG_MEAL && (
              <Button
                variant="outline"
                nativeButton={false}
                render={<Link to={LOG_MEAL.to} search={LOG_MEAL.search} />}
              >
                Log meal
              </Button>
            )}
            {NEW_TASK && (
              <CreateDialogAction request={captureRequest("task")}>
                New task
              </CreateDialogAction>
            )}
            <QuickActionsMenu />
          </>
        }
      />
      <div className="mt-2">
        <HouseholdVitals />
      </div>
      <div className="@container/today mt-3 pb-8">
        <div className="grid grid-cols-1 gap-(--record-card-gap) @min-[1000px]/today:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <div className="flex min-w-0 flex-col gap-(--record-card-gap)">
            <NeedsYouDigest />
            <HomeCard className="overflow-hidden p-0!">
              <QuerySection
                title="household key numbers"
                fallback={
                  <HomeRowsLoading
                    label="Loading household key numbers"
                    rows={1}
                  />
                }
              >
                <HomeKeyNumbers asOf={asOf} />
              </QuerySection>
            </HomeCard>
            <HomeCard>
              <CubbyHandled />
            </HomeCard>
            <Arriving />
            <HomeCard>
              <Section
                headingAs="h2"
                title="Browse records"
                caption="Jump into any record list or add a new item"
              >
                <Suspense
                  fallback={
                    <output className="block min-h-24 text-sm text-muted-foreground">
                      Loading record counts…
                    </output>
                  }
                >
                  <EntityCount />
                </Suspense>
              </Section>
            </HomeCard>
          </div>
          <aside
            aria-label="Household context"
            className="flex min-w-0 flex-col gap-(--record-card-gap)"
          >
            <HomeCard>
              <TodayAttention />
            </HomeCard>
            <HomeCard>
              <TodayMeals asOf={asOf} />
            </HomeCard>
            <HomeCard>
              <RecentActivityFeed limit={6} />
            </HomeCard>
            <HomeCard>
              <HomeMoney asOf={asOf} />
            </HomeCard>
            <HomeCard>
              <VisibleContent
                fallback={
                  <HomeRowsLoading label="Loading nutrition" rows={2} />
                }
              >
                <TodayNutrition initialDate={asOf.meals.from} />
              </VisibleContent>
            </HomeCard>
            <HomeCard>
              <HomePantry />
            </HomeCard>
            <PinnedViews />
            <WhereIsMyUpdate />
          </aside>
        </div>
      </div>
    </Page>
  );
}
