import { Link } from "@tanstack/react-router";

import { Page } from "~/entity/page/page";
import { TodayNutrition } from "~/features/meal/daily-nutrition";
import { formatCalendarDay } from "~/lib/date-format";
import { VisibleContent } from "~/lib/hooks/visible-content";
import { Button } from "~/ui/primitives/button";
import { Section } from "~/ui/surfaces/section";
import {
  DomainDot,
  SunroomSheet,
  Tray,
  TrayHeader,
  TrayTitle,
} from "~/ui/surfaces/sunroom";

import { Arriving } from "./arriving";
import { CubbyHandled } from "./cubby-handled";
import EntityCount from "./entitycount";
import type { HomeAsOfWindow } from "./home-as-of-window";
import { HomeCard, HomeRowsLoading } from "./home-list";
import { HomeMoney } from "./home-money";
import { HomePantry } from "./home-pantry";
import { TodayAttention } from "./house-card";
import { HouseholdVitals } from "./household-vitals";
import { TodayMeals } from "./meals-card";
import { NeedsYouDigest } from "./needs-you";
import { PinnedViews } from "./pinned-views";
import { RecentActivityFeed } from "./recent-activity-feed";
import { TodayKpis } from "./today-kpis";
import { UniversalComposerSlab } from "./universal-composer-slab";
import { WhereIsMyUpdate } from "./where-is-my-update";
import { WorkStatusLine } from "./work-status-line";

/**
 * Today, on the Sunroom ladder: the date and the household's one-sentence
 * pulse over a strip of KPI capsules, then the docked `/command` slab. Trays
 * group white sheets: Needs you (inline triage), Tonight's table and Today's
 * river (what's coming up, arriving and what changed) lead the main column;
 * Pantry, Monthly spend and the household context fill the second column from
 * 1000px of pane, and below that it follows the first.
 */
export function TodayPage({ asOf }: { asOf: HomeAsOfWindow }) {
  return (
    <Page variant="bare" layout="contained" canvas>
      <header className="flex flex-col gap-2 pt-2 pb-0.5 md:pt-3">
        <div className="flex min-w-0 flex-wrap items-end justify-between gap-x-4 gap-y-2">
          <div className="min-w-0">
            <h1 className="font-heading text-[1.625rem] leading-tight font-[650] tracking-[-0.025em] text-foreground-strong">
              {/* The loader's household-local day, so SSR and hydration print one title. */}
              {formatCalendarDay(asOf.meals.from, "weekdayLongMonthDay")}
            </h1>
            <div className="mt-0.5 text-sm text-muted-foreground">
              <WorkStatusLine />
            </div>
          </div>
          <TodayKpis asOf={asOf} />
        </div>
        <HouseholdVitals />
      </header>
      <div className="mt-2">
        <UniversalComposerSlab today={asOf.meals.from} />
      </div>
      <div className="@container/today mt-2.5 pb-6">
        <div className="grid grid-cols-1 gap-2.5 @min-[1000px]/today:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
          <div className="flex min-w-0 flex-col gap-2.5">
            <NeedsYouDigest />
            <TodayMeals asOf={asOf} />
            <Tray aria-labelledby="today-river">
              <TrayHeader>
                <TrayTitle id="today-river">
                  <DomainDot domain="plan" />
                  Today&rsquo;s river
                </TrayTitle>
                <Button
                  size="sm"
                  variant="ghost"
                  nativeButton={false}
                  render={<Link to="/calendar" />}
                >
                  Calendar →
                </Button>
              </TrayHeader>
              <HomeCard>
                <TodayAttention />
              </HomeCard>
              <Arriving />
              <HomeCard>
                <RecentActivityFeed limit={6} />
              </HomeCard>
            </Tray>
          </div>
          <aside
            aria-label="Household context"
            className="flex min-w-0 flex-col gap-2.5"
          >
            <HomePantry />
            <HomeMoney asOf={asOf} />
            <Tray aria-label="Cubby and you">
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
              <SunroomSheet className="px-3 py-2">
                <Section
                  headingAs="h2"
                  title="Browse records"
                  caption="Jump into any record list or add a new item"
                >
                  <EntityCount />
                </Section>
              </SunroomSheet>
            </Tray>
          </aside>
        </div>
      </div>
    </Page>
  );
}
