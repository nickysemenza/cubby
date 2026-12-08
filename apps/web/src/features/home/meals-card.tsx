import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { MEAL_TYPE_LABELS } from "@cubby/schemas/meal-classification";
import { useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { format, parseISO } from "date-fns";
import type { ReactNode } from "react";

import { actionsForSurface } from "~/entity/actions/action-items";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { EntityDisplayImagesProvider } from "~/entity/entity-media/entity-display-images";
import { mealListLabel } from "~/features/meal/meal-format";
import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { DenseCellContext } from "~/ui/data-ink/stacked-value";
import { FieldValueMark } from "~/ui/machinery/value-mark";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { QuerySection } from "~/ui/primitives/query-section";
import {
  DomainDot,
  SunroomSheet,
  Tray,
  TrayHeader,
  TrayTitle,
} from "~/ui/surfaces/sunroom";

import type { HomeAsOfWindow } from "./home-as-of-window";
import { HomeList, HomeRow, HomeRowsLoading } from "./home-list";

interface TodayMealsOperations {
  upcomingSummary: typeof meal.upcomingSummary;
}

const MEAL_ROWS = 5;

/** The recurring meal verbs: "What can I make?" and the shopping list. */
const mealActions = actionsForSurface("home-quick");

function TonightsTable({ children }: { children: ReactNode }) {
  return (
    <Tray aria-labelledby="today-meals">
      <TrayHeader>
        <TrayTitle id="today-meals">
          <DomainDot domain="cook" />
          Tonight&rsquo;s table
        </TrayTitle>
        <Button
          size="sm"
          variant="ghost"
          nativeButton={false}
          render={<Link to="/meals" />}
        >
          Week plan →
        </Button>
      </TrayHeader>
      <SunroomSheet className="px-3.5 py-3">{children}</SunroomSheet>
    </Tray>
  );
}

/**
 * Home's Tonight's table: today's planned meals lead, then what's planned up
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
        <TonightsTable>
          <HomeRowsLoading label="Loading meals" rows={2} />
        </TonightsTable>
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
  return (
    <TonightsTable>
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
        <EmptyState size="inline">
          Nothing planned this week. <Link to="/meals">Plan a meal</Link>.
        </EmptyState>
      ) : (
        <EntityDisplayImagesProvider
          refs={meals
            .slice(0, MEAL_ROWS)
            .map((item) => ({ entityKind: "meal", entityId: item.id }))}
        >
          <DenseCellContext.Provider value={{ linksTo: null }}>
            <p className="mb-1.5 text-xs text-muted-foreground">
              {tonight.length === 0
                ? "Nothing planned for today yet."
                : tonight.length === 1
                  ? "1 meal planned today"
                  : `${tonight.length} meals planned today`}
            </p>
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
                        "font-medium text-foreground-strong",
                    )}
                    leading={
                      item.date === asOf.meals.from
                        ? "Today"
                        : format(parseISO(item.date), "EEE")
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
      <p className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        {later > 0 && <span className="me-1">{later} more this week</span>}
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
    </TonightsTable>
  );
}
