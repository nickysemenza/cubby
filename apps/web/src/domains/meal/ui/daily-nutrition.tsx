import type { DiaryWeekOut } from "@cubby/schemas/diary";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type {
  LedgerPartyShortcode,
  MealShortcode,
} from "@cubby/schemas/identifiers";
import type { MealNutritionFood } from "@cubby/schemas/meal";
import {
  MEAL_TYPE_LABELS,
  type MealType,
} from "@cubby/schemas/meal-classification";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import {
  onlineManager,
  useMutation,
  useQuery,
  useQueries,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useMemo, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";

import { NutritionTrend } from "~/domains/coaching/ui/nutrition-trend";
import { useMemberToneLookup } from "~/entity/components/member-full-name";
import { useEntityOptions } from "~/entity/hooks/use-entity-options";
import { diary } from "~/integrations/tanstack-query/generated/domains/diary.gen";
import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { authClient } from "~/lib/auth-client";
import { formatCalendarDay } from "~/lib/date-format";
import { shiftPlainDate } from "~/lib/household-date";
import { useHouseholdToday } from "~/lib/use-household-today";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import type { Icon } from "~/ui/icon";
import { ActivityIcon } from "~/ui/icons/activity.gen";
import { AddIcon } from "~/ui/icons/add.gen";
import { CaloriesIcon } from "~/ui/icons/calories.gen";
import { CameraIcon } from "~/ui/icons/camera.gen";
import { CookIcon } from "~/ui/icons/cook.gen";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { LabelsIcon } from "~/ui/icons/labels.gen";
import { MoreIcon } from "~/ui/icons/more.gen";
import { PeopleIcon } from "~/ui/icons/people.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "~/ui/primitives/tabs";
import { PrevNextButtons } from "~/ui/surfaces/prev-next-buttons";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { AddFoodDialog } from "./add-food-dialog";
import { DiaryBudgetStrip } from "./diary-budget-strip";
import { DiaryDayReview } from "./diary-day-review";
import {
  DiaryMealEntry,
  type DiaryFoodActions,
  type DirectFood,
} from "./diary-meal-entry";
import {
  computeDiaryPersonBudget,
  sortMealsChronologically,
  repeatFoodEvidence,
  type DiaryPersonBudget,
} from "./diary-model";
import { DiaryTransferDialog } from "./diary-transfer-dialog";
import { DiaryWeekStrip } from "./diary-week-strip";
import { FastLogSheet, type FastLogMode } from "./fast-log-sheet";
import { NutritionSummary } from "./meal-nutrition-summary";
import { mealTypeIcon } from "./meal-options";
import { RepeatDiaryDialog } from "./repeat-diary-dialog";
import {
  SharedPortionBalancer,
  type DiaryPreparationTarget,
} from "./shared-portion-balancer";
import { useInvalidateMeals } from "./use-meal-mutations";

const QUICK_SLOTS: readonly MealType[] = [
  "breakfast",
  "lunch",
  "snack",
  "dinner",
];

const MORE_LOG_MODES = [
  { mode: "barcode", label: "Scan barcode", Icon: LabelsIcon },
  { mode: "voice", label: "Voice", Icon: ActivityIcon },
  { mode: "quick", label: "Quick macros", Icon: CaloriesIcon },
] as const satisfies readonly {
  mode: FastLogMode;
  label: string;
  Icon: Icon;
}[];

type MemberView = LedgerPartyShortcode | "both";

const subscribeOnline = (notify: () => void) => onlineManager.subscribe(notify);
const readOnline = () => onlineManager.isOnline() && navigator.onLine;
const serverOnline = () => true;

export function DailyNutrition(props: Parameters<typeof Diary>[0]) {
  const online = useSyncExternalStore(
    subscribeOnline,
    readOnline,
    serverOnline,
  );
  return (
    <Tabs defaultValue="diary">
      <TabsList variant="line" aria-label="Nutrition">
        <TabsTrigger value="diary">Diary</TabsTrigger>
        <TabsTrigger value="trend">Trend</TabsTrigger>
        <Link
          to="/health"
          className="px-3 text-sm font-medium text-primary hover:underline"
        >
          Health
        </Link>
      </TabsList>
      {!online && (
        <output className="block text-sm text-warning-ink">
          Offline. Saved totals and measurements may be out of date. Reconnect
          to refresh or save changes.
        </output>
      )}
      <TabsContent value="diary">
        <Diary {...props} />
      </TabsContent>
      <TabsContent value="trend">
        <NutritionTrend />
      </TabsContent>
    </Tabs>
  );
}
function Diary({
  date,
  initialToday,
  onDateChange,
}: {
  date?: string;
  initialToday: string;
  onDateChange: (date: string) => void;
}) {
  const today = useHouseholdToday(initialToday) ?? initialToday;
  const selectedDate = date ?? today;
  const invalidate = useInvalidateMeals();

  const session = authClient.useSession();
  const lookupTone = useMemberToneLookup();
  const signedInPartyCode = session.data?.user
    ? lookupTone({
        id: session.data.user.id,
        email: session.data.user.email,
      })
    : undefined;

  const nutritionQuery = useQuery({
    ...meal.getNutrition.queryOptions({ date: selectedDate }),
    refetchOnReconnect: "always",
    refetchInterval: ({ state }) => {
      const next = state.data?.nextTransitionAt;
      return next ? Math.max(1000, next.getTime() - Date.now() + 250) : false;
    },
  });
  const partyOptions = useEntityOptions("ledgerParty", { include: ["kind"] });

  const householdMembers = useMemo(() => {
    const byId = new Map<
      LedgerPartyShortcode,
      { id: LedgerPartyShortcode; name: string }
    >();
    for (const item of partyOptions.items) {
      if (item.kind === "member") {
        // SAFETY: `entity: "ledgerParty"` filter options publish the entity's own shortcode.
        const id = item.id as LedgerPartyShortcode;
        byId.set(id, { id, name: item.label });
      }
    }
    for (const person of nutritionQuery.data?.people ?? []) {
      if (!byId.has(person.eater.id)) {
        byId.set(person.eater.id, person.eater);
      }
    }
    const list = [...byId.values()];
    if (signedInPartyCode) {
      list.sort((a, b) =>
        a.id === signedInPartyCode
          ? -1
          : b.id === signedInPartyCode
            ? 1
            : a.name.localeCompare(b.name),
      );
    }
    return list;
  }, [partyOptions.items, nutritionQuery.data?.people, signedInPartyCode]);

  const [selectedView, setSelectedView] = useState<MemberView | null>(null);
  const activeView: MemberView = useMemo(() => {
    if (selectedView === "both" && householdMembers.length > 1) return "both";
    if (
      selectedView &&
      selectedView !== "both" &&
      householdMembers.some((m) => m.id === selectedView)
    ) {
      return selectedView;
    }
    if (
      signedInPartyCode &&
      householdMembers.some((m) => m.id === signedInPartyCode)
    ) {
      return signedInPartyCode as LedgerPartyShortcode;
    }
    return householdMembers[0]?.id ?? "both";
  }, [selectedView, householdMembers, signedInPartyCode]);

  const weekday = new Date(selectedDate + "T12:00:00Z").getUTCDay();
  const weekStart = shiftPlainDate(selectedDate, -((weekday + 6) % 7));
  const householdWeeks = useQueries({
    queries: householdMembers.map(({ id }) => ({
      ...diary.week.queryOptions({ ledgerPartyId: id, from: weekStart }),
      refetchOnReconnect: "always" as const,
      refetchInterval: ({ state }: { state: { data?: DiaryWeekOut } }) => {
        const next = state.data?.nextTransitionAt;
        return next ? Math.max(1000, next.getTime() - Date.now() + 250) : false;
      },
    })),
    combine: (results) =>
      results.map(({ data, isError }) => ({ data, isError })),
  });
  const budgets = useMemo<DiaryPersonBudget[]>(() => {
    const peopleById = new Map(
      (nutritionQuery.data?.people ?? []).map((p) => [p.eater.id, p]),
    );
    return householdMembers.map((member, index) => {
      const targets = householdWeeks[index]?.data?.days.find(
        (day) => day.date === selectedDate,
      )?.targets;
      return computeDiaryPersonBudget(
        peopleById.get(member.id) ?? null,
        member,
        targets ? { ...targets, fiber: null, source: "program" } : undefined,
      );
    });
  }, [
    householdMembers,
    householdWeeks,
    nutritionQuery.data?.people,
    selectedDate,
  ]);

  const activeBudget =
    activeView === "both"
      ? budgets[0]
      : (budgets.find((b) => b.eater.id === activeView) ?? budgets[0]);

  const [fastLog, setFastLog] = useState<{
    mode: FastLogMode;
    mealId?: MealShortcode | null;
    mealType?: MealType | null;
  } | null>(null);
  const [repeatOpen, setRepeatOpen] = useState(false);
  const [transfer, setTransfer] = useState<{
    food: MealNutritionFood;
    memberId: LedgerPartyShortcode;
    action: "move" | "copy";
  } | null>(null);
  const [editingFood, setEditingFood] =
    useState<Parameters<typeof AddFoodDialog>[0]["editing"]>();
  const [balancerTarget, setBalancerTarget] =
    useState<DiaryPreparationTarget | null>(null);

  const removeFood = useMutation(
    meal.removeFood.mutationOptions({
      onSuccess: () => {
        invalidate();
        toast.success("Food removed");
      },
      onError: (error) => {
        toast.error(getErrorMessage(error) || "Could not remove food");
      },
    }),
  );

  const copyFoodToPartner = useMutation(
    meal.saveFood.mutationOptions({
      onSuccess: () => {
        invalidate();
        toast.success("Logged for partner too");
      },
      onError: (error) => {
        toast.error(getErrorMessage(error) || "Could not copy food");
      },
    }),
  );

  const dayMeals = useMemo(
    () => sortMealsChronologically(nutritionQuery.data?.meals ?? []),
    [nutritionQuery.data?.meals],
  );

  const missingQuickSlots = useMemo(() => {
    const present = new Set(
      dayMeals.map((entry) => fieldValueOf(entry.fields.mealType)),
    );
    return QUICK_SLOTS.filter((slot) => !present.has(slot));
  }, [dayMeals]);

  // Photos and the meal's kind live on the meal records, not the nutrition read.
  const dayRecords = useQuery(
    meal.getByDateRange.queryOptions({ from: selectedDate, to: selectedDate }),
  );
  const mealRows = useMemo(
    () => new Map((dayRecords.data ?? []).map((row) => [row.id, row])),
    [dayRecords.data],
  );

  const move = (days: number) =>
    onDateChange(shiftPlainDate(selectedDate, days));

  const relativeDayBadge =
    selectedDate > today
      ? { label: "Planned", variant: "info" as const }
      : selectedDate === shiftPlainDate(today, -1)
        ? { label: "Yesterday", variant: "secondary" as const }
        : selectedDate === today
          ? null
          : {
              label: formatCalendarDay(selectedDate, "weekdayShort"),
              variant: "outline" as const,
            };

  const peopleToRender = useMemo(() => {
    const peopleMap = new Map(
      (nutritionQuery.data?.people ?? []).map((p) => [p.eater.id, p]),
    );
    const selectedMembers =
      activeView === "both"
        ? householdMembers
        : householdMembers.filter((m) => m.id === activeView);
    return selectedMembers.map((member) => ({
      member,
      person: peopleMap.get(member.id) ?? null,
    }));
  }, [activeView, householdMembers, nutritionQuery.data?.people]);

  const copyToEater = (food: DirectFood, partnerId: LedgerPartyShortcode) => {
    const evidence = repeatFoodEvidence(food.evidence, true);
    if (food.sourceKind === "product" && food.amount) {
      copyFoodToPartner.mutate({
        mealId: food.meal.id,
        ledgerPartyId: partnerId,
        sourceKind: "product",
        productId: food.productId,
        amount: food.amount,
        isEstimate: food.isEstimate,
        evidence,
      });
    } else if (food.sourceKind === "ingredient" && food.amount) {
      copyFoodToPartner.mutate({
        mealId: food.meal.id,
        ledgerPartyId: partnerId,
        sourceKind: "ingredient",
        ingredientId: food.ingredientId,
        amount: food.amount,
        isEstimate: food.isEstimate,
        evidence,
      });
    } else if (food.sourceKind === "manual") {
      copyFoodToPartner.mutate({
        mealId: food.meal.id,
        ledgerPartyId: partnerId,
        sourceKind: "manual",
        fdcId: food.usda?.food.fdcId,
        portionDescription: food.usda?.portionDescription,
        name: food.name,
        amount: food.amount,
        nutrients: food.nutrients,
        isEstimate: food.isEstimate,
        evidence,
      });
    }
  };

  const openBalancer = (
    food: Extract<MealNutritionFood, { sourceKind: "recipe" }>,
  ) =>
    setBalancerTarget({
      targetMealId: food.meal.id,
      sourceMealId: food.sourceMealId,
      mealRecipeId: food.mealRecipeId,
    });
  const foodActions: DiaryFoodActions = {
    onEdit: (food, eater) => {
      if (food.sourceKind === "recipe") openBalancer(food);
      else setEditingFood({ food, eaterId: eater.id });
    },
    onTransfer: (food, eater, action) =>
      setTransfer({ food, memberId: eater.id, action }),
    onRemove: (food) => {
      if (!removeFood.isPending)
        removeFood.mutate({ mealId: food.meal.id, id: food.id });
    },
    onCopyToEater: (food, eater) => copyToEater(food, eater.id),
    onBalance: openBalancer,
  };

  return (
    <Stack gap="md">
      <Row justify="between" align="center" gap="md" wrap>
        <Row gap="sm" align="center" wrap>
          <PrevNextButtons
            previous={{ label: "Previous day", onClick: () => move(-1) }}
            next={{ label: "Next day", onClick: () => move(1) }}
          >
            <DatePickerInput
              value={selectedDate}
              onChange={(value) => {
                if (value) onDateChange(value);
              }}
              aria-label="Nutrition date"
              className="min-h-11 w-44"
            />
          </PrevNextButtons>
          {selectedDate !== today ? (
            <Button
              type="button"
              variant="ghost"
              className="min-h-11"
              onClick={() => onDateChange(today)}
            >
              Today
            </Button>
          ) : null}
          {relativeDayBadge ? (
            <Badge variant={relativeDayBadge.variant}>
              {relativeDayBadge.label}
            </Badge>
          ) : null}
        </Row>

        <Row gap="xs" align="center" wrap>
          {householdMembers.length > 1 ? (
            <fieldset
              aria-label="Household member view"
              className="m-0 inline-flex rounded-control border border-border bg-well p-0.5"
            >
              {householdMembers.map((member) => (
                <button
                  key={member.id}
                  type="button"
                  aria-pressed={activeView === member.id}
                  onClick={() => setSelectedView(member.id)}
                  className={cn(
                    "min-h-11 rounded-[calc(var(--brand-radius-control)-2px)] px-2.5 py-1 text-xs font-medium transition-colors sm:min-h-8",
                    activeView === member.id
                      ? "bg-sheet text-foreground-strong shadow-[var(--shadow-sheet)]"
                      : "text-foreground-secondary hover:text-foreground",
                  )}
                >
                  {member.name}
                </button>
              ))}
              <button
                type="button"
                aria-pressed={activeView === "both"}
                onClick={() => setSelectedView("both")}
                className={cn(
                  "inline-flex min-h-11 items-center gap-1 rounded-[calc(var(--brand-radius-control)-2px)] px-2.5 py-1 text-xs font-medium transition-colors sm:min-h-8",
                  activeView === "both"
                    ? "bg-sheet text-foreground-strong shadow-[var(--shadow-sheet)]"
                    : "text-foreground-secondary hover:text-foreground",
                )}
              >
                <PeopleIcon className="size-3.5" />
                Both
              </button>
            </fieldset>
          ) : null}
        </Row>
      </Row>

      <DiaryWeekStrip
        date={selectedDate}
        today={today}
        members={peopleToRender.map(({ member }) => member)}
        weeks={peopleToRender.map(
          ({ member }) =>
            householdWeeks[householdMembers.indexOf(member)] ?? {
              isError: false,
            },
        )}
        from={weekStart}
        onSelect={onDateChange}
      />

      <Row
        gap="xs"
        align="center"
        as="fieldset"
        aria-label="Food logging"
        className="sticky top-0 z-10 m-0 min-w-0 bg-canvas py-1"
      >
        <Button
          type="button"
          className="min-h-11 min-w-0 flex-1 sm:min-h-8 sm:flex-none"
          onClick={() => setFastLog({ mode: "recent" })}
        >
          <AddIcon className="size-4" />
          Add food
        </Button>
        <Button
          type="button"
          variant="outline"
          className="min-h-11 sm:min-h-8"
          onClick={() => setFastLog({ mode: "photo" })}
        >
          <CameraIcon className="size-4" />
          Photo
        </Button>
        <Button
          type="button"
          variant="outline"
          className="min-h-11 sm:min-h-8"
          onClick={() => setFastLog({ mode: "leftovers" })}
        >
          <CookIcon className="size-4" />
          Leftovers
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="outline"
                size="icon"
                className="size-11 sm:size-8"
                aria-label="More ways to log"
              />
            }
          >
            <MoreIcon className="size-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {MORE_LOG_MODES.map(({ mode, label, Icon }) => (
              <DropdownMenuItem
                key={mode}
                className="min-h-11 sm:min-h-8"
                onClick={() => setFastLog({ mode })}
              >
                <Icon />
                {label}
              </DropdownMenuItem>
            ))}
            <DropdownMenuItem
              className="min-h-11 sm:min-h-8"
              onClick={() => setRepeatOpen(true)}
            >
              <CopyIcon />
              Repeat day or meal
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </Row>

      {nutritionQuery.data ? (
        <DiaryBudgetStrip
          budgets={
            activeView === "both" ? budgets : activeBudget ? [activeBudget] : []
          }
          showMembers={activeView === "both"}
        />
      ) : null}

      {signedInPartyCode &&
      selectedDate <= today &&
      peopleToRender.some(({ member }) => member.id === signedInPartyCode) ? (
        <DiaryDayReview
          key={selectedDate}
          date={selectedDate}
          memberId={signedInPartyCode as LedgerPartyShortcode}
        />
      ) : null}

      {nutritionQuery.error ? (
        <Row gap="sm" align="center">
          <p role="alert" className="text-sm text-destructive">
            Couldn’t load nutrition. {getErrorMessage(nutritionQuery.error)}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void nutritionQuery.refetch()}
          >
            Retry
          </Button>
        </Row>
      ) : nutritionQuery.isPaused && !nutritionQuery.data ? (
        <Description>Diary unavailable offline.</Description>
      ) : nutritionQuery.isLoading ? (
        <LoadingLine label="Loading diary…" />
      ) : (
        <section aria-label="Meals" className="min-w-0">
          {dayMeals.length === 0 ? (
            <p className="m-0 text-sm font-medium text-foreground-strong">
              No meals yet.
            </p>
          ) : (
            dayMeals.map((entry) => {
              const row = mealRows.get(entry.id);
              return (
                <DiaryMealEntry
                  key={entry.id}
                  meal={entry}
                  mealKind={row ? fieldValueOf(row.fields.mealKind) : null}
                  images={row ? fieldValueOf(row.fields.displayImages) : null}
                  recipes={row?.recipes.map(({ recipe }) => recipe) ?? []}
                  eaters={peopleToRender}
                  members={householdMembers}
                  onAdd={() => setFastLog({ mode: "recent", mealId: entry.id })}
                  actions={foodActions}
                />
              );
            })
          )}
          {dayRecords.isError && dayMeals.length > 0 ? (
            <Description size="xs">
              Meal photos couldn’t load. Portions and totals are unaffected.
            </Description>
          ) : null}
          {missingQuickSlots.length > 0 ? (
            <Row
              gap="xs"
              align="center"
              wrap
              className="border-t border-border pt-3"
            >
              <span className="text-xs text-muted-foreground">
                Start another meal
              </span>
              {missingQuickSlots.map((slot) => {
                const Icon = mealTypeIcon(slot);
                return (
                  <Button
                    key={slot}
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="min-h-11 sm:min-h-0"
                    onClick={() =>
                      setFastLog({ mode: "recent", mealType: slot })
                    }
                  >
                    <Icon className="size-3.5" />
                    {MEAL_TYPE_LABELS[slot]}
                  </Button>
                );
              })}
            </Row>
          ) : null}
        </section>
      )}

      {/* Overlays */}
      <FastLogSheet
        open={fastLog != null}
        date={selectedDate}
        initialMode={fastLog?.mode ?? "recent"}
        initialMealId={fastLog?.mealId ?? null}
        initialMealType={fastLog?.mealType ?? null}
        initialWho={activeView}
        dayMeals={dayMeals}
        budgets={budgets}
        onClose={() => setFastLog(null)}
        onOpenBalancer={(target) => setBalancerTarget(target)}
      />

      {transfer ? (
        <DiaryTransferDialog {...transfer} onClose={() => setTransfer(null)} />
      ) : null}

      <RepeatDiaryDialog
        open={repeatOpen}
        targetDate={selectedDate}
        onOpenChange={setRepeatOpen}
      />

      {balancerTarget ? (
        <SharedPortionBalancer
          open
          {...balancerTarget}
          budgets={budgets}
          onClose={() => setBalancerTarget(null)}
        />
      ) : null}

      {editingFood ? (
        <AddFoodDialog
          mealId={editingFood.food.meal.id}
          date={editingFood.food.meal.date}
          open
          onOpenChange={(open) => {
            if (!open) setEditingFood(undefined);
          }}
          editing={editingFood}
        />
      ) : null}
    </Stack>
  );
}

export function TodayNutrition({ initialDate }: { initialDate: string }) {
  const today = useHouseholdToday(initialDate) ?? initialDate;
  return (
    <Section
      aria-label="Today's nutrition"
      title="Today’s nutrition"
      headingAs="h2"
      actions={
        <Link to="/meals" search={{ view: "nutrition", date: today }}>
          Open diary
        </Link>
      }
    >
      <NutritionSummary input={{ date: today }} compact />
    </Section>
  );
}
