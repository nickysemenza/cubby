import type { MealRecipeId } from "@cubby/schemas/identifiers";
import type { ShoppingListDecisionNode } from "@cubby/schemas/meal";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { ArrowCounterClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowCounterClockwise";
import { CopyIcon } from "@phosphor-icons/react/dist/csr/Copy";
import { hashKey, useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useId, useMemo } from "react";
import { match } from "ts-pattern";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entityDetailLink } from "~/entity/entities";
import type { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { copyTextWithToast } from "~/lib/clipboard";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCurrency } from "~/lib/number-format";
import { DatePickerInput } from "~/ui/dates/date-picker-input";
import { EmptyState } from "~/ui/feedback/empty-state";
import { ListLoadingSkeleton } from "~/ui/feedback/loading-skeletons";
import { QuerySection } from "~/ui/feedback/query-section";
import { useHydrated } from "~/ui/hooks/use-hydrated";
import { Panel } from "~/ui/layout/panel";
import { Row } from "~/ui/layout/row";
import { Section } from "~/ui/layout/section";
import { Stack } from "~/ui/layout/stack";
import { Button } from "~/ui/primitives/button";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Badge } from "~/ui/reui/badge";
import { Description } from "~/ui/text/description";

import type { ShoppingListView } from "./meal-search";
import { RecipeDecisionNodesList } from "./recipe-decision-nodes";
import { ShoppingCard } from "./shopping-card";
import { ShoppingMatrix } from "./shopping-matrix";
import {
  buildShoppingColumns,
  groupShoppingDecisionNodes,
  type ShoppingDecisionGroup,
  shoppingRowsToText,
} from "./shopping-model";
import { ShoppingOmissionNote } from "./shopping-omission-note";
import { ShoppingTable } from "./shopping-table";
import {
  useShoppingList,
  useShoppingRows,
  useUpdateMealRecipeDecisions,
} from "./use-shopping-list";

type ShoppingListOptions = ReturnType<typeof meal.getShoppingList.queryOptions>;

const MEAL_CHIP_WIDTHS = ["w-40", "w-36", "w-44", "w-32"];

interface ShoppingListPageProps {
  view: ShoppingListView;
  from?: string;
  to?: string;
  excluded: readonly string[];
  onRangeChange: (range: { from?: string; to?: string }) => void;
  onExcludedChange: (next: ReadonlySet<string>) => void;
}

export function ShoppingListPage({
  view,
  from,
  to,
  excluded: excludedParam,
  onRangeChange,
  onExcludedChange,
}: ShoppingListPageProps) {
  const {
    options,
    range,
    excluded,
    toggleExcluded,
    checked,
    toggleChecked,
    clearChecked,
  } = useShoppingList(from, to, excludedParam, onExcludedChange);
  const fromId = useId();
  const toId = useId();

  return (
    <Stack>
      <Row align="end" wrap gap="md" className="w-full print:hidden">
        <Stack gap="xs">
          <label htmlFor={fromId} className="text-xs text-muted-foreground">
            From
          </label>
          <DatePickerInput
            id={fromId}
            value={range.from || null}
            clearable
            className="w-full sm:w-44"
            onChange={(value) =>
              onRangeChange({ from: value ?? undefined, to })
            }
          />
        </Stack>
        <Stack gap="xs">
          <label htmlFor={toId} className="text-xs text-muted-foreground">
            To
          </label>
          <DatePickerInput
            id={toId}
            value={range.to || null}
            clearable
            className="w-full sm:w-44"
            onChange={(value) =>
              onRangeChange({ from, to: value ?? undefined })
            }
          />
        </Stack>
        <ShoppingListActions
          options={options}
          range={range}
          checked={checked}
          excluded={excluded}
          onClearChecked={clearChecked}
        />
      </Row>

      {/* Keyed by the read: a new range or exclusion shows its own
          placeholder, never the previous scope's rows. */}
      <QuerySection
        key={hashKey(options.queryKey)}
        title="your shopping list"
        fallback={<ShoppingListPlaceholder />}
      >
        <ShoppingListContent
          options={options}
          view={view}
          checked={checked}
          excluded={excluded}
          onToggleExcluded={toggleExcluded}
          onToggleCheck={toggleChecked}
        />
      </QuerySection>
    </Stack>
  );
}

/**
 * Copy and Clear ticks read the list without suspending the toolbar. Until
 * hydration the Button holds itself inert, so its data-derived state applies
 * only afterwards and the server's pending read renders like the client's
 * streamed one.
 */
function ShoppingListActions({
  options,
  range,
  checked,
  excluded,
  onClearChecked,
}: {
  options: ShoppingListOptions;
  range: { from: string; to: string };
  checked: ReadonlySet<string>;
  excluded: ReadonlySet<string>;
  onClearChecked: () => void;
}) {
  const hydrated = useHydrated();
  const { data, isFetching } = useQuery(options);
  const { rows, unexpanded, buyCount, remaining } = useShoppingRows(
    data,
    checked,
    excluded,
  );
  return (
    <Row
      gap="sm"
      align="center"
      className="ml-auto w-full justify-end sm:w-auto print:hidden"
    >
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="min-h-11"
        disabled={
          hydrated &&
          (isFetching || (rows.length === 0 && unexpanded.length === 0))
        }
        onClick={() => {
          void copyTextWithToast(
            shoppingRowsToText(
              rows,
              range,
              unexpanded.map((gap) => `${gap.name}: ${gap.reason}`),
            ),
            "Shopping list copied",
          );
        }}
      >
        <CopyIcon />
        Copy
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="min-h-11"
        disabled={hydrated && remaining === buyCount}
        onClick={onClearChecked}
      >
        <ArrowCounterClockwiseIcon />
        Clear ticks
      </Button>
    </Row>
  );
}

/** The meal toggles and ingredient rows as static boxes while a range streams. */
function ShoppingListPlaceholder() {
  return (
    <>
      <Row wrap gap="sm" aria-hidden className="print:hidden">
        {MEAL_CHIP_WIDTHS.map((width) => (
          <Skeleton key={width} className={cn("h-11 sm:h-6", width)} />
        ))}
      </Row>
      <ListLoadingSkeleton label="Adding up what you need…" />
    </>
  );
}

function ShoppingListContent({
  options,
  view,
  checked,
  excluded,
  onToggleExcluded,
  onToggleCheck,
}: {
  options: ShoppingListOptions;
  view: ShoppingListView;
  checked: ReadonlySet<string>;
  excluded: ReadonlySet<string>;
  onToggleExcluded: (mealId: string) => void;
  onToggleCheck: (key: string) => void;
}) {
  const { data, isFetching } = useSuspenseQuery(options);
  const { rows, unexpanded, decisionNodes, buyCount, remaining } =
    useShoppingRows(data, checked, excluded);
  const { columns, groups } = useMemo(
    () => buildShoppingColumns(data, excluded),
    [data, excluded],
  );
  const decisionGroups = useMemo(
    () => groupShoppingDecisionNodes(data, excluded),
    [data, excluded],
  );
  const {
    updateDecisions,
    isPending: isUpdatingDecisions,
    pendingMealRecipeId,
  } = useUpdateMealRecipeDecisions();

  if (data.meals.length === 0)
    return (
      <Description>
        No meals planned in this range.{" "}
        <Link to="/meals" className="underline">
          Plan some meals
        </Link>
        .
      </Description>
    );

  return (
    <>
      {/* Meal include/exclude toggles. Interactive chrome — on paper the
          excluded ones simply aren't in the list. */}
      <Row wrap gap="sm" className="print:hidden">
        {data.meals.map((m) => {
          const isOut = excluded.has(m.id);
          return (
            <Badge
              key={m.id}
              variant={isOut ? "outline" : "secondary"}
              className={cn(
                // Free-form meal names — opt out of the mono-uppercase stamp.
                "h-auto min-h-11 cursor-pointer px-2 py-1 font-sans text-xs tracking-normal normal-case sm:min-h-0",
                isOut && "border-dashed text-muted-foreground line-through",
              )}
              render={
                <button
                  type="button"
                  aria-label={`Toggle ${m.name || formatCalendarDay(m.date, "weekdayNumeric")}`}
                  onClick={() => onToggleExcluded(m.id)}
                />
              }
            >
              {m.name || formatCalendarDay(m.date, "weekdayNumeric")}
              {m.name
                ? ` · ${formatCalendarDay(m.date, "weekdayNumeric")}`
                : ""}
            </Badge>
          );
        })}
      </Row>

      {/* Above the renderer switch: an omission in the DATA, so it holds
          whichever way the rows are drawn — and whether or not there are
          any rows at all. Not exclusion-aware: the server never offered
          omitted meals as columns in the first place. */}
      <ShoppingOmissionNote
        unexpanded={unexpanded}
        omittedMeals={data.omittedMeals}
      />

      {decisionGroups.length > 0 && (
        <ShoppingDecisionsPanel
          groups={decisionGroups}
          activeNodes={decisionNodes}
          isUpdating={isUpdatingDecisions || isFetching}
          pendingMealRecipeId={pendingMealRecipeId}
          onUpdateDecisions={updateDecisions}
        />
      )}

      {buyCount === 0 && (
        <EmptyState size="inline">
          Nothing to buy for the selected meals.
        </EmptyState>
      )}
      {(
        [
          ["buy", "To buy"],
          ["usuallyOnHand", "Usually on hand"],
          ["covered", "Recorded stock covers"],
        ] as const
      ).map(([membership, heading]) => {
        const sectionRows = rows.filter(
          (row) => row.item.membership === membership,
        );
        if (sectionRows.length === 0 && membership !== "usuallyOnHand")
          return null;
        return (
          <Section
            key={membership}
            title={heading}
            headingAs="h2"
            count={sectionRows.length}
            caption={
              membership === "buy" ? (
                <>
                  {remaining} of {buyCount} left
                  {data.pricedItems > 0 && (
                    <>
                      {" · "}~{formatCurrency(data.estimatedTotal)} for{" "}
                      {data.pricedItems} of {buyCount} priced
                    </>
                  )}
                </>
              ) : undefined
            }
          >
            {membership === "usuallyOnHand" && (
              <Description>
                Assumed available. Required quantities are shown for review;
                recorded inventory is unchanged.
              </Description>
            )}
            {sectionRows.length === 0 ? (
              <Description>No usually-on-hand ingredients needed.</Description>
            ) : (
              <>
                {view === "matrix" && (
                  <Stack gap="sm" className="sm:hidden print:hidden">
                    <Description as="div" size="xs">
                      Matrix view needs a wider screen — showing the list.
                    </Description>
                    {sectionRows.map((r) => (
                      <ShoppingCard
                        key={r.key}
                        row={r}
                        onToggleCheck={() => onToggleCheck(r.key)}
                      />
                    ))}
                  </Stack>
                )}
                {match(view)
                  .with("matrix", () => (
                    <ShoppingMatrix
                      rows={sectionRows}
                      columns={columns}
                      groups={groups}
                      unexpanded={unexpanded}
                      excluded={excluded}
                      onToggleCheck={onToggleCheck}
                    />
                  ))
                  .with("list", () => (
                    <ShoppingTable
                      rows={sectionRows}
                      excluded={excluded}
                      onToggleCheck={onToggleCheck}
                      decisionNodes={decisionNodes}
                      onUpdateDecisions={updateDecisions}
                      isUpdatingDecisions={isUpdatingDecisions}
                    />
                  ))
                  .exhaustive()}
              </>
            )}
          </Section>
        );
      })}
    </>
  );
}

function ShoppingDecisionsPanel({
  groups,
  activeNodes,
  isUpdating,
  pendingMealRecipeId,
  onUpdateDecisions,
}: {
  groups: ShoppingDecisionGroup[];
  activeNodes: readonly ShoppingListDecisionNode[];
  isUpdating: boolean;
  pendingMealRecipeId: string | null;
  onUpdateDecisions: (
    mealRecipeId: MealRecipeId,
    decisions: RecipeDecisions,
  ) => void;
}) {
  return (
    <Panel
      tone="default"
      title="Recipe choices & prep"
      headingAs="h2"
      caption="Pick ingredient options or mark sub-recipes already made — shopping quantities update live."
      actions={
        isUpdating ? (
          <span className="text-2xs text-muted-foreground">Updating…</span>
        ) : undefined
      }
      className="print:hidden"
    >
      <Stack gap="sm" className="divide-y">
        {groups.map((group) => {
          const isGroupPending = pendingMealRecipeId === group.mealRecipeId;
          return (
            <Stack
              key={group.mealRecipeId}
              gap="xs"
              className={cn(
                "pt-2 first:pt-0",
                isGroupPending && "opacity-70 transition-opacity",
              )}
            >
              <Row align="center" gap="xs" wrap className="text-xs">
                <Link
                  {...entityDetailLink("meal", group.mealId)}
                  className="text-muted-foreground hover:underline"
                >
                  {group.mealName ||
                    formatCalendarDay(group.date, "weekdayNumeric")}
                  {group.mealName
                    ? ` · ${formatCalendarDay(group.date, "weekdayNumeric")}`
                    : ""}
                </Link>
                <span aria-hidden className="text-muted-foreground">
                  /
                </span>
                <EntityRefLink
                  entity="recipe"
                  id={group.recipeId}
                  name={group.recipeName}
                />
              </Row>
              <RecipeDecisionNodesList
                nodes={group.nodes}
                allNodes={activeNodes}
                recipeName={group.recipeName}
                isPending={isGroupPending}
                onUpdateDecisions={onUpdateDecisions}
              />
            </Stack>
          );
        })}
      </Stack>
    </Panel>
  );
}
