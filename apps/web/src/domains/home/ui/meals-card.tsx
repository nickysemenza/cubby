import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { MEAL_TYPE_LABELS } from "@cubby/schemas/meal-classification";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import type { ReactNode } from "react";

import { mealListLabel } from "~/domains/meal/ui/meal-format";
import { actionsForSurface } from "~/entity/actions/action-items";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { EntityDisplayImagesProvider } from "~/entity/entity-media/entity-display-images";
import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { DenseCellContext } from "~/ui/data-ink/stacked-value";
import { FieldValueMark } from "~/ui/machinery/value-mark";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { QuerySection } from "~/ui/primitives/query-section";
import { Panel } from "~/ui/surfaces/panel";

import type { HomeAsOfWindow } from "./home-as-of-window";
import { HomeList, HomeRow, HomeRowsLoading, TodaySection } from "./home-list";

/** Home rows paint no column header, so names keep their entity icons. */
const UNLINKED_DENSE_CELL = { linksTo: null };

interface TodayMealsOperations {
  upcomingSummary: typeof meal.upcomingSummary;
}

const MEAL_ROWS = 5;

/** The recurring meal verbs: "What can I make?" and the shopping list. */
const mealActions = actionsForSurface("home-quick");

function MealsSection({
  summary,
  children,
}: {
  /** Today's count beside the title, so the sheet opens on the rows. */
  summary?: ReactNode;
  children: ReactNode;
}) {
  return (
    <TodaySection
      id="today-meals"
      title="Meals"
      domain="cook"
      count={
        summary != null ? (
          <span className="truncate text-xs text-muted-foreground">
            {summary}
          </span>
        ) : null
      }
      action={<Link to="/meals">Week plan</Link>}
    >
      <Panel tone="default" flush className="px-3.5 py-1.5">
        {children}
      </Panel>
    </TodaySection>
  );
}

/**
 * Today's Meals: today's planned meals lead, then what's planned up
 * to a week out, read from a bounded projection over the calendar's canonical
 * date ordering.
 *
 * The date window is computed once in the household timezone by the route
 * loader, so SSR and hydration use the same query key and the same "today".
 */
export function TodayMeals(props: Parameters<typeof TodayMealsContent>[0]) {
  return (
    <QuerySection
      title="meals"
      resetKey={props.asOf.meals.from}
      fallback={
        <MealsSection>
          <HomeRowsLoading label="Loading meals" rows={2} />
        </MealsSection>
      }
    >
      <TodayMealsContent {...props} />
    </QuerySection>
  );
}

function TodayMealsContent({
  asOf,
  operations,
}: {
  asOf: HomeAsOfWindow;
  /** Replaces the upcoming-summary transport for a local browser host. */
  operations?: TodayMealsOperations;
}) {
  const upcomingSummary = operations?.upcomingSummary ?? meal.upcomingSummary;
  const mealsQuery = useSuspenseQuery(upcomingSummary.queryOptions(asOf.meals));
  const meals = mealsQuery.data ?? [];
  const later = meals.length - MEAL_ROWS;
  const tonight = meals.filter((item) => item.date === asOf.meals.from);
  const summary =
    mealsQuery.data === undefined || meals.length === 0
      ? null
      : tonight.length === 0
        ? "Nothing planned for today yet"
        : `${countLabel(tonight.length, "meal")} planned today`;
  return (
    <MealsSection summary={summary}>
      {mealsQuery.isError ? (
        <ErrorDisplay
          error={mealsQuery.error}
          title="meals"
          onRetry={() => void mealsQuery.refetch()}
          className="mt-2"
        />
      ) : mealsQuery.data === undefined ? (
        <HomeRowsLoading label="Loading meals" rows={2} />
      ) : meals.length === 0 ? (
        <EmptyState size="inline" className="py-1.5">
          Nothing planned this week. <Link to="/meals">Plan a meal</Link>.
        </EmptyState>
      ) : (
        <EntityDisplayImagesProvider
          refs={meals
            .slice(0, MEAL_ROWS)
            .map((item) => ({ entityKind: "meal", entityId: item.id }))}
        >
          <DenseCellContext.Provider value={UNLINKED_DENSE_CELL}>
            <HomeList label="Meals ahead">
              {meals.slice(0, MEAL_ROWS).map((item) => {
                const mealType = fieldValueOf(item.fields.mealType);
                const label = mealListLabel({
                  name: item.name,
                  date: item.date,
                  mealType,
                });
                const slot = mealType ? MEAL_TYPE_LABELS[mealType] : null;
                return (
                  <HomeRow
                    key={item.id}
                    // The meal link stretches over the row, so the whole
                    // line (day label included) opens the meal.
                    className={cn(
                      "relative",
                      item.date === asOf.meals.from &&
                        "font-medium text-foreground-strong [&>span:first-child]:font-medium [&>span:first-child]:text-foreground-strong",
                    )}
                    leading={
                      item.date === asOf.meals.from
                        ? "Today"
                        : formatCalendarDay(item.date, "weekdayShort")
                    }
                  >
                    <EntityRefLink
                      entity="meal"
                      id={item.id}
                      name={label}
                      qualifier={slot && slot !== label ? slot : null}
                      className="max-w-full min-w-0 after:absolute after:inset-0"
                    />
                    <FieldValueMark envelope={item.fields.mealType}>
                      {null}
                    </FieldValueMark>
                  </HomeRow>
                );
              })}
            </HomeList>
          </DenseCellContext.Provider>
        </EntityDisplayImagesProvider>
      )}
      <p className="flex flex-wrap items-center gap-1.5 border-t border-hairline-soft py-1.5 text-xs text-muted-foreground">
        {/* Always present, so the meal verbs keep the trailing edge. */}
        <span className="me-auto">
          {later > 0 ? `${formatCount(later)} more this week` : null}
        </span>
        {mealActions.map((action) => (
          <Button
            key={action.id}
            size="xs"
            variant="outline"
            nativeButton={false}
            className="rounded-full"
            render={<Link to={action.path} search={action.search} />}
          >
            {action.name}
          </Button>
        ))}
      </p>
    </MealsSection>
  );
}
