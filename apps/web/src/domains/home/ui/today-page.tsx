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
import { TodayEvents } from "./today-events";
import { WhereIsMyUpdate } from "./where-is-my-update";
import { WorkStatusLine } from "./work-status-line";

/**
 * Today: the household date and one-sentence status, then a daily agenda of
 * priority questions, Schedule (calendar highlights, tasks and arrivals), and
 * Meals. The single outcome digest (Cubby handled), saved views, update status,
 * nutrition, inventory and spend fill the second column from 1000px of pane;
 * full audit history lives in Work → Changes.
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
            <Link
              to="/year-in-review"
              preload={false}
              className="ml-auto inline-flex min-h-8 items-center text-sm font-medium text-link hover:underline focus-visible:outline-ring max-md:ml-0 [@media(pointer:coarse)]:min-h-11"
            >
              Year in Review{" "}
              <span className="ml-1" aria-hidden>
                →
              </span>
            </Link>
          </header>
        </PageBand>
      }
    >
      <HouseholdVitals />
      <div className="@container/today mt-3 pb-6">
        <div className="grid grid-cols-1 gap-x-5 gap-y-5 @min-[1000px]/today:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
          <div className="flex min-w-0 flex-col gap-5">
            <NeedsYouDigest />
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
            <TodayMeals asOf={asOf} />
          </div>
          <aside
            aria-label="Household context"
            className="flex min-w-0 flex-col gap-5"
          >
            <div className="flex min-w-0 flex-col gap-1.5">
              <HomeCard>
                <CubbyHandled />
              </HomeCard>
              <PinnedViews />
              <WhereIsMyUpdate />
              <HomeCard>
                <VisibleContent
                  fallback={
                    <HomeRowsLoading label="Loading nutrition" rows={2} />
                  }
                >
                  <TodayNutrition initialDate={asOf.meals.from} />
                </VisibleContent>
              </HomeCard>
            </div>
            <HomePantry />
            <HomeMoney asOf={asOf} />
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
