import { getRouteApi, Link } from "@tanstack/react-router";

import { TodayNutrition } from "~/domains/meal/ui/daily-nutrition";
import { installFeatures } from "~/domains/registry";
import { PageBand } from "~/entity/page/entity-page-header";
import { Page } from "~/entity/page/page";
import { formatCalendarDay } from "~/lib/date-format";
import { VisibleContent } from "~/lib/hooks/visible-content";

import { Arriving } from "./arriving";
import { CubbyHandled } from "./cubby-handled";
import type { HomeAsOfWindow } from "./home-as-of-window";
import { HomeCard, HomeRowsLoading, TodaySection } from "./home-list";
import { HomeMoney } from "./home-money";
import { HomePantry } from "./home-pantry";
import { TodayAttention } from "./house-card";
import { HouseholdVitals } from "./household-vitals";
import { TodayMeals } from "./meals-card";
import { NeedsYouDigest } from "./needs-you";
import { PinnedViews } from "./pinned-views";
import { RecentActivityFeed } from "./recent-activity-feed";
import { TodayEvents } from "./today-events";
import { WhereIsMyUpdate } from "./where-is-my-update";
import { WorkStatusLine } from "./work-status-line";

/**
 * Today: the date and the household's one-sentence pulse, then plain
 * sections of hairline sheets on the canvas. Needs you, Meals and Schedule
 * lead the main column, with What changed as its own sheet after them;
 * inventory, spend and the household context fill the second column from
 * 1000px of pane, and below that it follows the first. The page's one filled
 * action is the first Needs-you answer.
 */
function TodayPage({ asOf }: { asOf: HomeAsOfWindow }) {
  return (
    <Page
      variant="bare"
      layout="contained"
      canvas
      band={
        <PageBand className="max-md:pt-4 max-md:pb-0">
          <header className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5">
            <h1 className="heading-page leading-tight">
              {/* The loader's household-local day, so SSR and hydration print one title. */}
              {formatCalendarDay(asOf.meals.from, "weekdayLongMonthDay")}
            </h1>
            <div className="text-sm text-muted-foreground max-md:basis-full">
              <WorkStatusLine />
            </div>
          </header>
        </PageBand>
      }
    >
      <HouseholdVitals />
      <div className="@container/today mt-3 pb-6">
        <div className="grid grid-cols-1 gap-x-5 gap-y-5 @min-[1000px]/today:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
          <div className="flex min-w-0 flex-col gap-5">
            <NeedsYouDigest />
            <TodayMeals asOf={asOf} />
            <TodaySection
              id="today-schedule"
              title="Schedule"
              action={<Link to="/calendar">Calendar</Link>}
            >
              <TodayEvents day={asOf.meals.from} />
              <HomeCard>
                <TodayAttention />
              </HomeCard>
              <Arriving />
            </TodaySection>
            <HomeCard>
              <RecentActivityFeed limit={6} />
            </HomeCard>
          </div>
          <aside
            aria-label="Household context"
            className="flex min-w-0 flex-col gap-5"
          >
            <HomePantry />
            <HomeMoney asOf={asOf} />
            <div className="flex min-w-0 flex-col gap-1.5">
              <HomeCard>
                <CubbyHandled />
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
              <PinnedViews />
              <WhereIsMyUpdate />
            </div>
          </aside>
        </div>
      </div>
    </Page>
  );
}

const homeRoute = getRouteApi("/");

export function HomeRoutePage() {
  // Home sits outside `_authenticated`, which otherwise installs the feature
  // registry its pickers read; idempotent.
  installFeatures();
  const { asOf } = homeRoute.useLoaderData();
  return <TodayPage asOf={asOf} />;
}
