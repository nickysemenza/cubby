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
import type { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { copyTextWithToast } from "~/lib/clipboard";
import { formatCalendarDay } from "~/lib/date-format";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { formatCurrency } from "~/lib/number-format";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { ListLoadingSkeleton } from "~/ui/primitives/loading-skeletons";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { MealDependencyTree } from "./meal-dependency-tree";
import type { ShoppingListView } from "./meal-search";
import { buildShoppingByMealTree } from "./meal-tree-model";
import { RecipeDecisionNodesList } from "./recipe-decision-nodes";
import { ShoppingCard } from "./shopping-card";
import { ShoppingMatrix } from "./shopping-matrix";
import {
  buildShoppingColumns,
  groupShoppingDecisionNodes,
  type ShoppingDecisionGroup,
  type ShoppingRow,
  shoppingRowsToText,
} from "./shopping-model";
import { ShoppingOmissionNote } from "./shopping-omission-note";
import { ShoppingTable } from "./shopping-table";
import {
  useShoppingList,
  useShoppingRows,
  useUpdateMealRecipeDecisions,
} from "./use-shopping-list";

const ASSUMED_TAP_WATER_NAMES = new Set([
  "water",
  "tap water",
  "cold water",
  "warm water",
  "hot water",
  "boiling water",
  "ice water",
  "ice",
]);

const isAssumedTapWater = (row: ShoppingRow): boolean =>
  row.item.membership === "buy" &&
  row.item.haveValue == null &&
  ASSUMED_TAP_WATER_NAMES.has(row.item.name.trim().toLowerCase());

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
  const { rows, unexpanded, decisionNodes, buyCount } = useShoppingRows(
    data,
    checked,
    excluded,
  );
  const { columns, groups } = useMemo(
    () => buildShoppingColumns(data, excluded),
    [data, excluded],
  );
  const decisionGroups = useMemo(
    () => groupShoppingDecisionNodes(data, excluded),
    [data, excluded],
  );
  const byMealRows = useMemo(
    () =>
      view === "meal"
        ? buildShoppingByMealTree({ data, excluded, checked })
        : [],
    [view, data, excluded, checked],
  );
  const {
    updateDecisions,
    isPending: isUpdatingDecisions,
    pendingMealRecipeId,
  } = useUpdateMealRecipeDecisions();

  const buyRows = useMemo(
    () =>
      rows.filter(
        (row) => row.item.membership === "buy" && !isAssumedTapWater(row),
      ),
    [rows],
  );
  const onHandRows = useMemo(
    () =>
      rows.filter(
        (row) =>
          row.item.membership === "usuallyOnHand" || isAssumedTapWater(row),
      ),
    [rows],
  );
  const coveredRows = useMemo(
    () => rows.filter((row) => row.item.membership === "covered"),
    [rows],
  );
  const remainingBuy = buyRows.filter((r) => !r.isChecked).length;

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

  const renderSectionContent = (sectionRows: ShoppingRow[]) => (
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
        .with("meal", () => null)
        .exhaustive()}
    </>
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

      {view !== "meal" && decisionGroups.length > 0 && (
        <ShoppingDecisionsPanel
          groups={decisionGroups}
          activeNodes={decisionNodes}
          isUpdating={isUpdatingDecisions || isFetching}
          pendingMealRecipeId={pendingMealRecipeId}
          onUpdateDecisions={updateDecisions}
        />
      )}

      {view === "meal" ? (
        <Section
          title="Planned meals & ingredients"
          headingAs="h2"
          count={byMealRows.length}
          caption={
            <>
              {remainingBuy} of {buyRows.length} to buy
              {data.pricedItems > 0 && (
                <>
                  {" · "}~{formatCurrency(data.estimatedTotal)} for{" "}
                  {data.pricedItems} of {buyCount} priced
                </>
              )}
            </>
          }
        >
          {byMealRows.length === 0 ? (
            <EmptyState size="inline">
              No active meals selected in this range.
            </EmptyState>
          ) : (
            <MealDependencyTree
              mode="shopping"
              rows={byMealRows}
              defaultExpanded="all"
              isPending={isUpdatingDecisions || isFetching}
              onUpdateDecisions={updateDecisions}
              onToggleCheck={onToggleCheck}
            />
          )}
        </Section>
      ) : (
        <>
          {buyRows.length === 0 ? (
            <EmptyState size="inline">
              Nothing to buy for the selected meals.
            </EmptyState>
          ) : (
            <Section
              title="To buy"
              headingAs="h2"
              count={buyRows.length}
              caption={
                <>
                  {remainingBuy} of {buyRows.length} left
                  {data.pricedItems > 0 && (
                    <>
                      {" · "}~{formatCurrency(data.estimatedTotal)} for{" "}
                      {data.pricedItems} of {buyCount} priced
                    </>
                  )}
                </>
              }
            >
              {renderSectionContent(buyRows)}
            </Section>
          )}

          {onHandRows.length > 0 && (
            <Disclosure
              summary={`Usually on hand & tap water (${onHandRows.length})`}
              keepFolded
              className="border-t pt-3"
            >
              <Stack gap="sm" className="pt-2">
                <Description size="xs">
                  Assumed pantry staples and tap water — tucked out of your
                  primary buy list. Recorded inventory is unchanged.
                </Description>
                {renderSectionContent(onHandRows)}
              </Stack>
            </Disclosure>
          )}

          {coveredRows.length > 0 && (
            <Disclosure
              summary={`Recorded stock covers (${coveredRows.length})`}
              keepFolded
              className="border-t pt-3"
            >
              <div className="pt-2">{renderSectionContent(coveredRows)}</div>
            </Disclosure>
          )}
        </>
      )}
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
                <EntityRefLink
                  entity="meal"
                  id={group.mealId}
                  name={
                    group.mealName ||
                    formatCalendarDay(group.date, "weekdayNumeric")
                  }
                  qualifier={
                    group.mealName
                      ? formatCalendarDay(group.date, "weekdayNumeric")
                      : null
                  }
                />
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
