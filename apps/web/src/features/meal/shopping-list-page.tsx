import type { MealRecipeId } from "@cubby/schemas/identifiers";
import type { ShoppingListDecisionNode } from "@cubby/schemas/meal";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { countLabel } from "@cubby/shared/pluralize";
import { ArrowCounterClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowCounterClockwise";
import { CopyIcon } from "@phosphor-icons/react/dist/csr/Copy";
import { hashKey, useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useId, useMemo, useState } from "react";
import { match } from "ts-pattern";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { copyTextWithToast } from "~/lib/clipboard";
import { formatCalendarDay } from "~/lib/date-format";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import {
  type UnitSystemPreference,
  useUnitSystemPreference,
} from "~/lib/quantity-presentation";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { DualCostSummaryInline } from "~/ui/data-ink/dual-cost-display";
import { UnitSystemSwitch } from "~/ui/data-ink/quantity-display";
import { Picker } from "~/ui/forms/picker";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { ListLoadingSkeleton } from "~/ui/primitives/loading-skeletons";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Disclosure } from "~/ui/surfaces/disclosure";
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

type ShoppingListOptions = ReturnType<typeof meal.getShoppingList.queryOptions>;
type ShoppingGroupMode = "alpha" | "category";

const GROUP_MODE_OPTIONS: readonly {
  value: ShoppingGroupMode;
  label: string;
}[] = [
  { value: "alpha", label: "A–Z" },
  { value: "category", label: "Category" },
];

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
  const [unitPreference, setUnitPreference] = useUnitSystemPreference();
  const [groupMode, setGroupMode] = useState<ShoppingGroupMode>("alpha");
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
        <Stack gap="xs">
          <span className="text-xs text-muted-foreground">Units</span>
          <UnitSystemSwitch
            value={unitPreference}
            onValueChange={setUnitPreference}
          />
        </Stack>
        {view === "list" ? (
          <Stack gap="xs">
            <span className="text-xs text-muted-foreground">Order</span>
            <Picker
              mode="segmented"
              label="Shopping list grouping"
              options={GROUP_MODE_OPTIONS}
              value={groupMode}
              onValueChange={(next) => {
                if (next === "alpha" || next === "category") setGroupMode(next);
              }}
            />
          </Stack>
        ) : null}
        <ShoppingListActions
          options={options}
          range={range}
          checked={checked}
          excluded={excluded}
          preference={unitPreference}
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
          preference={unitPreference}
          groupByCategory={groupMode === "category"}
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
  preference,
  onClearChecked,
}: {
  options: ShoppingListOptions;
  range: { from: string; to: string };
  checked: ReadonlySet<string>;
  excluded: ReadonlySet<string>;
  preference: UnitSystemPreference;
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
        className="min-h-11 sm:min-h-0"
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
              preference,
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
        className="min-h-11 sm:min-h-0"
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
  preference,
  groupByCategory,
  checked,
  excluded,
  onToggleExcluded,
  onToggleCheck,
}: {
  options: ShoppingListOptions;
  view: ShoppingListView;
  preference: UnitSystemPreference;
  groupByCategory: boolean;
  checked: ReadonlySet<string>;
  excluded: ReadonlySet<string>;
  onToggleExcluded: (mealId: string) => void;
  onToggleCheck: (key: string) => void;
}) {
  const { data, isFetching } = useSuspenseQuery(options);
  const {
    buyRows,
    onHandRows,
    coveredRows,
    unexpanded,
    decisionNodes,
    costSummary,
    remaining,
  } = useShoppingRows(data, checked, excluded);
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

  const renderSectionContent = (
    sectionRows: ShoppingRow[],
    allowCategoryGrouping = false,
  ) => (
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
              preference={preference}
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
            preference={preference}
            onToggleCheck={onToggleCheck}
          />
        ))
        .with("list", () => (
          <ShoppingTable
            rows={sectionRows}
            excluded={excluded}
            preference={preference}
            groupByCategory={allowCategoryGrouping && groupByCategory}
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
          any rows at all. */}
      <ShoppingOmissionNote
        unexpanded={unexpanded}
        omittedMeals={data.omittedMeals}
      />

      {view !== "meal" && decisionGroups.length > 0 && (
        <ShoppingDecisionsDisclosure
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
            <span className="inline-flex flex-wrap items-baseline gap-x-1.5">
              <span>
                {remaining} of {buyRows.length} to buy
              </span>
              {costSummary.pricedCount > 0 ? (
                <>
                  <span>·</span>
                  <DualCostSummaryInline summary={costSummary} />
                </>
              ) : null}
            </span>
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
              preference={preference}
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
                <span className="inline-flex flex-wrap items-baseline gap-x-1.5">
                  <span>
                    {remaining} of {buyRows.length} left
                  </span>
                  {costSummary.pricedCount > 0 ? (
                    <>
                      <span>·</span>
                      <DualCostSummaryInline summary={costSummary} />
                    </>
                  ) : null}
                </span>
              }
            >
              {renderSectionContent(buyRows, true)}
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

function ShoppingDecisionsDisclosure({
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
  const uniqueNames = useMemo(() => {
    const names: string[] = [];
    const seen = new Set<string>();
    for (const group of groups) {
      for (const node of group.nodes) {
        if (!seen.has(node.name)) {
          seen.add(node.name);
          names.push(node.name);
        }
      }
    }
    return names;
  }, [groups]);

  const totalNodes = groups.reduce((acc, g) => acc + g.nodes.length, 0);
  const previewNames =
    uniqueNames.length <= 3
      ? uniqueNames.join(", ")
      : `${uniqueNames.slice(0, 3).join(", ")} +${uniqueNames.length - 3}`;

  return (
    <Disclosure
      summary={
        <span className="inline-flex flex-wrap items-baseline gap-x-1.5 text-xs">
          <span className="font-medium text-foreground">
            Recipe choices &amp; prep
          </span>
          <span className="text-muted-foreground">
            · {countLabel(totalNodes, "choice")} ({previewNames})
          </span>
          {isUpdating ? (
            <span className="text-2xs text-muted-foreground">· Updating…</span>
          ) : null}
        </span>
      }
      keepFolded
      className="rounded-md border border-border bg-muted/35 px-3 py-2 print:hidden"
    >
      <Stack gap="sm" className="divide-y pt-2.5">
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
    </Disclosure>
  );
}
