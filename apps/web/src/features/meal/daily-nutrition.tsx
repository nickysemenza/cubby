import type { DiaryWeekOut } from "@cubby/schemas/diary";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type {
  LedgerPartyShortcode,
  MealShortcode,
} from "@cubby/schemas/identifiers";
import type {
  MealNutritionFood,
  MealNutritionPerson,
} from "@cubby/schemas/meal";
import {
  MEAL_TYPE_LABELS,
  type MealType,
} from "@cubby/schemas/meal-classification";
import { hasKnownEstimate } from "@cubby/schemas/nutrition";
import { getErrorMessage } from "@cubby/shared";
import {
  onlineManager,
  useMutation,
  useQuery,
  useQueries,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { type ReactNode, useMemo, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { useMemberToneLookup } from "~/entity/components/member-full-name";
import { entityDetailLink } from "~/entity/entities";
import { useEntityOptions } from "~/entity/hooks/use-entity-options";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { NutritionTrend } from "~/features/coaching/nutrition-trend";
import { diary } from "~/integrations/tanstack-query/generated/domains/diary.gen";
import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { authClient } from "~/lib/auth-client";
import { formatCalendarDay } from "~/lib/date-format";
import { shiftPlainDate } from "~/lib/household-date";
import { useHouseholdToday } from "~/lib/use-household-today";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { ActivityIcon } from "~/ui/icons/activity.gen";
import { AddIcon } from "~/ui/icons/add.gen";
import { AdjustIcon } from "~/ui/icons/adjust.gen";
import { CaloriesIcon } from "~/ui/icons/calories.gen";
import { CameraIcon } from "~/ui/icons/camera.gen";
import { CookIcon } from "~/ui/icons/cook.gen";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { DeleteIcon } from "~/ui/icons/delete.gen";
import { EditIcon } from "~/ui/icons/edit.gen";
import { LabelsIcon } from "~/ui/icons/labels.gen";
import { PeopleIcon } from "~/ui/icons/people.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "~/ui/primitives/tabs";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { PrevNextButtons } from "~/ui/surfaces/prev-next-buttons";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";
import { SunroomSheet } from "~/ui/surfaces/sunroom";

import { AddFoodDialog } from "./add-food-dialog";
import { DiaryBudgetStrip } from "./diary-budget-strip";
import { DiaryDayReview } from "./diary-day-review";
import {
  computeDiaryPersonBudget,
  DIARY_STATUS_LABELS,
  diaryFoodKey,
  mealSlotDisplayName,
  resolveFoodStatus,
  sortMealsChronologically,
  type DiaryFoodStatus,
  type DiaryPersonBudget,
} from "./diary-model";
import { DiaryTransferDialog } from "./diary-transfer-dialog";
import { DiaryWeekStrip } from "./diary-week-strip";
import { FastLogSheet, type FastLogMode } from "./fast-log-sheet";
import {
  foodNutritionSource,
  FoodNutritionFixLink,
  FoodAmountReadout,
} from "./food-amount-editor";
import {
  EstimateEvidence,
  MealMacroInline,
  MealTotalDisclosure,
  SpokenMeasure,
} from "./meal-contributions";
import { hasMissingAlternatives, mealEstimateText } from "./meal-measurement";
import { MealNutritionEstimates } from "./meal-nutrition";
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

type MemberView = LedgerPartyShortcode | "both";

function sourceBadgeLabel(food: MealNutritionFood): string {
  switch (food.sourceKind) {
    case "product":
      return "Product";
    case "ingredient":
      return "Ingredient";
    case "recipe":
      return "Recipe";
    case "manual":
      return "Quick";
  }
}

function sourceEstimateCopy(food: MealNutritionFood): string {
  switch (food.sourceKind) {
    case "product":
      return food.isEstimate
        ? "Logged as a rough estimate; totals follow the product’s current nutrition and unit mappings."
        : "Entered amount stays fixed; nutrition follows the product’s current label and USDA mappings.";
    case "ingredient":
      return food.isEstimate
        ? "Logged as a rough estimate; totals follow the ingredient’s linked products."
        : "Entered amount stays fixed; nutrition follows the ingredient’s linked products.";
    case "recipe":
      return "Entered portion stays fixed; nutrition follows the recipe and preparation yield.";
    case "manual":
      return food.isEstimate
        ? "Nutrition was entered directly as a rough estimate."
        : "Nutrition was entered directly for this serving.";
  }
}

function statusBadgeVariant(
  status: DiaryFoodStatus,
): "info" | "secondary" | "warning" | "outline" {
  switch (status) {
    case "planned":
      return "info";
    case "assumed":
      return "outline";
    case "skipped":
      return "warning";
    case "logged":
      return "secondary";
  }
}

function FoodTitleLink({ food }: { food: MealNutritionFood }) {
  if (food.sourceKind === "manual") return <span>{food.name}</span>;
  const ref =
    food.sourceKind === "recipe"
      ? { entity: "recipe" as const, id: food.recipeId }
      : food.sourceKind === "ingredient"
        ? { entity: "ingredient" as const, id: food.ingredientId }
        : { entity: "product" as const, id: food.productId };
  return <EntityRefLink {...ref} name={food.name} />;
}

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
    who?: MemberView;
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

  const presentSlotTypes = useMemo(
    () =>
      new Set(
        dayMeals
          .map((m) => fieldValueOf(m.fields.mealType))
          .filter((slot): slot is MealType => slot != null),
      ),
    [dayMeals],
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

  const handleCopyToPartner = (
    food: Exclude<MealNutritionFood, { sourceKind: "recipe" }>,
    partnerId: LedgerPartyShortcode,
  ) => {
    if (food.sourceKind === "product" && food.amount) {
      copyFoodToPartner.mutate({
        mealId: food.meal.id,
        ledgerPartyId: partnerId,
        sourceKind: "product",
        productId: food.productId,
        amount: food.amount,
        isEstimate: food.isEstimate,
      });
    } else if (food.sourceKind === "ingredient" && food.amount) {
      copyFoodToPartner.mutate({
        mealId: food.meal.id,
        ledgerPartyId: partnerId,
        sourceKind: "ingredient",
        ingredientId: food.ingredientId,
        amount: food.amount,
        isEstimate: food.isEstimate,
      });
    } else if (food.sourceKind === "manual") {
      copyFoodToPartner.mutate({
        mealId: food.meal.id,
        ledgerPartyId: partnerId,
        sourceKind: "manual",
        ...(food.usda ? { fdcId: food.usda.food.fdcId } : {}),
        name: food.name,
        amount: food.amount,
        nutrients: food.nutrients,
        isEstimate: food.isEstimate,
      });
    }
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
                    "min-h-8 rounded-[calc(var(--brand-radius-control)-2px)] px-2.5 py-1 text-xs font-medium transition-colors",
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
                  "inline-flex min-h-8 items-center gap-1 rounded-[calc(var(--brand-radius-control)-2px)] px-2.5 py-1 text-xs font-medium transition-colors",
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

      <div className="sticky top-0 z-10 grid gap-2 bg-canvas">
        <Row
          gap="xs"
          align="center"
          wrap
          as="fieldset"
          aria-label="Food logging"
          className="min-w-0 py-1"
        >
          <Button type="button" onClick={() => setFastLog({ mode: "recent" })}>
            <AddIcon className="size-4" />
            Search food
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setFastLog({ mode: "barcode" })}
          >
            <LabelsIcon className="size-3.5" />
            Barcode
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setFastLog({ mode: "photo" })}
          >
            <CameraIcon className="size-3.5" />
            Photo
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setFastLog({ mode: "voice" })}
          >
            <ActivityIcon className="size-3.5" />
            Voice
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setFastLog({ mode: "quick" })}
          >
            <CaloriesIcon className="size-3.5" />
            Quick macros
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setFastLog({ mode: "leftovers" })}
          >
            <CookIcon className="size-3.5" />
            Leftovers
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setRepeatOpen(true)}
          >
            <CopyIcon className="size-3.5" />
            Repeat day or meal
          </Button>
        </Row>

        {nutritionQuery.data ? (
          <DiaryBudgetStrip
            budgets={
              activeView === "both"
                ? budgets
                : activeBudget
                  ? [activeBudget]
                  : []
            }
            showMembers={activeView === "both"}
          />
        ) : null}
      </div>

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
        <>
          {/* Diary meal timeline */}
          <div
            className={cn(
              "grid gap-6",
              activeView === "both" && peopleToRender.length > 1
                ? "lg:grid-cols-2"
                : "grid-cols-1",
            )}
          >
            {peopleToRender.map(({ member, person }) => {
              const partner =
                householdMembers.find((m) => m.id !== member.id) ?? null;
              return (
                <MemberDiaryTimeline
                  key={member.id}
                  review={
                    member.id === signedInPartyCode && selectedDate <= today ? (
                      <DiaryDayReview
                        key={selectedDate}
                        date={selectedDate}
                        memberId={member.id}
                      />
                    ) : null
                  }
                  member={member}
                  partner={partner}
                  showMemberHeader={activeView === "both"}
                  person={person}
                  dayMeals={dayMeals}
                  presentSlotTypes={presentSlotTypes}
                  onAddToMeal={(mealId) =>
                    setFastLog({ mode: "recent", mealId, who: member.id })
                  }
                  onAddToSlot={(mealType) =>
                    setFastLog({ mode: "recent", mealType, who: member.id })
                  }
                  onTransferFood={(food, action) =>
                    setTransfer({ food, memberId: member.id, action })
                  }
                  onEditFood={(food) => {
                    if (food.sourceKind === "recipe") {
                      setBalancerTarget({
                        targetMealId: food.meal.id,
                        sourceMealId: food.sourceMealId,
                        mealRecipeId: food.mealRecipeId,
                      });
                    } else {
                      setEditingFood({ food, eaterId: member.id });
                    }
                  }}
                  onRemoveFood={(food) => {
                    if (!removeFood.isPending) {
                      removeFood.mutate({ mealId: food.meal.id, id: food.id });
                    }
                  }}
                  onCopyToPartner={
                    partner
                      ? (food) => handleCopyToPartner(food, partner.id)
                      : undefined
                  }
                  onBalanceRecipe={(food) =>
                    setBalancerTarget({
                      targetMealId: food.meal.id,
                      sourceMealId: food.sourceMealId,
                      mealRecipeId: food.mealRecipeId,
                    })
                  }
                />
              );
            })}
          </div>
        </>
      )}

      {/* Overlays */}
      <FastLogSheet
        open={fastLog != null}
        date={selectedDate}
        initialMode={fastLog?.mode ?? "recent"}
        initialMealId={fastLog?.mealId ?? null}
        initialMealType={fastLog?.mealType ?? null}
        initialWho={fastLog?.who ?? activeView}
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

function MemberDiaryTimeline({
  member,
  review,
  partner,
  showMemberHeader,
  person,
  dayMeals,
  presentSlotTypes,
  onAddToMeal,
  onAddToSlot,
  onEditFood,
  onTransferFood,
  onRemoveFood,
  onCopyToPartner,
  onBalanceRecipe,
}: {
  review: ReactNode;
  member: { id: LedgerPartyShortcode; name: string };
  partner: { id: LedgerPartyShortcode; name: string } | null;
  showMemberHeader: boolean;
  person: MealNutritionPerson | null;
  dayMeals: readonly MealNutritionFood["meal"][];
  presentSlotTypes: ReadonlySet<MealType>;
  onAddToMeal: (mealId: MealShortcode) => void;
  onAddToSlot: (mealType: MealType) => void;
  onTransferFood: (food: MealNutritionFood, action: "move" | "copy") => void;
  onEditFood: (food: MealNutritionFood) => void;
  onRemoveFood: (
    food: Exclude<MealNutritionFood, { sourceKind: "recipe" }>,
  ) => void;
  onCopyToPartner?: (
    food: Exclude<MealNutritionFood, { sourceKind: "recipe" }>,
  ) => void;
  onBalanceRecipe: (
    food: Extract<MealNutritionFood, { sourceKind: "recipe" }>,
  ) => void;
}) {
  const invalidate = useInvalidateMeals();
  const update = useMutation(
    meal.setIntakeIntent.mutationOptions({
      onSuccess: () => {
        invalidate();
      },
      onError: () => toast.error("Couldn’t update this portion. Try again."),
    }),
  );
  const foodsByMealId = useMemo(() => {
    const map = new Map<MealShortcode, MealNutritionFood[]>();
    for (const food of person?.foods ?? []) {
      const list = map.get(food.meal.id);
      if (list) list.push(food);
      else map.set(food.meal.id, [food]);
    }
    return map;
  }, [person?.foods]);

  const mealSummaryById = useMemo(
    () => new Map((person?.meals ?? []).map((m) => [m.meal.id, m])),
    [person?.meals],
  );

  const missingQuickSlots = QUICK_SLOTS.filter(
    (slot) => !presentSlotTypes.has(slot),
  );

  return (
    <section aria-label={`${member.name} diary`} className="min-w-0">
      <Stack gap="sm">
        {showMemberHeader ? (
          <h3 className="text-sm font-semibold text-foreground-strong">
            <EntityRefLink
              entity="ledgerParty"
              id={member.id}
              name={member.name}
              bare
            />
          </h3>
        ) : null}

        {review}

        {dayMeals.length === 0 ? (
          <div className="border-y border-border py-3">
            <Stack gap="sm">
              <p className="text-sm font-medium text-foreground-strong">
                No meals yet.
              </p>
              <Row gap="xs" wrap>
                {QUICK_SLOTS.map((slot) => {
                  const Icon = mealTypeIcon(slot);
                  return (
                    <Button
                      key={slot}
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => onAddToSlot(slot)}
                    >
                      <Icon className="size-3.5" />
                      {MEAL_TYPE_LABELS[slot]}
                    </Button>
                  );
                })}
              </Row>
            </Stack>
          </div>
        ) : (
          dayMeals.map((m) => {
            const mealType = fieldValueOf(m.fields.mealType);
            const SlotIcon = mealTypeIcon(mealType);
            const foods = foodsByMealId.get(m.id) ?? [];
            const summary = mealSummaryById.get(m.id);
            const actualFoods = foods.filter(
              (food) =>
                food.intakeState === "logged" ||
                food.intakeState === "assumed_eaten",
            );
            const projectedFoods = foods.filter(
              (food) => food.intakeState !== "skipped",
            );
            const hasPlans = projectedFoods.length > actualFoods.length;
            const projectedKcal =
              summary && hasPlans
                ? mealEstimateText(
                    summary.projectedTotals.nutrition.kcal,
                    "kcal",
                    "kcal",
                    {
                      rough: summary.projectedHasEstimates,
                      incompleteAlternatives: projectedFoods.some((food) =>
                        hasMissingAlternatives(food.totals.nutrition.kcal),
                      ),
                    },
                  )
                : null;

            return (
              <SunroomSheet key={m.id} className="overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
                  <Row align="center" gap="xs" wrap className="min-w-0">
                    <SlotIcon className="size-4 shrink-0 text-muted-foreground" />
                    <h4 className="truncate text-sm font-semibold text-foreground-strong">
                      <EntityRefLink
                        entity="meal"
                        id={m.id}
                        name={mealSlotDisplayName(m)}
                        bare
                      />
                    </h4>
                    {mealType && m.name ? (
                      <Badge variant="secondary" size="xs">
                        {MEAL_TYPE_LABELS[mealType]}
                      </Badge>
                    ) : null}
                  </Row>

                  <Row align="center" gap="sm" wrap>
                    {summary ? (
                      <span className="font-mono text-xs text-muted-foreground tabular-nums">
                        {actualFoods.length > 0 ? (
                          <MealMacroInline
                            nutrition={summary.totals.nutrition}
                            foods={actualFoods}
                            rough={summary.hasEstimates}
                          />
                        ) : (
                          "Nothing logged"
                        )}
                        {projectedKcal ? (
                          <span className="block text-2xs">
                            <SpokenMeasure
                              text={`With plans · ${projectedKcal.text}`}
                              spoken={`With plans. ${projectedKcal.spoken}`}
                            />
                          </span>
                        ) : null}
                      </span>
                    ) : null}
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      aria-label={`Add food to ${mealSlotDisplayName(m)} for ${member.name}`}
                      onClick={() => onAddToMeal(m.id)}
                    >
                      <AddIcon className="size-3" />
                      Add
                    </Button>
                  </Row>
                </div>

                {summary && projectedFoods.length > 0 ? (
                  <div className="px-3 pt-1">
                    <MealTotalDisclosure
                      totals={summary.totals}
                      foods={actualFoods}
                    />
                    {hasPlans ? (
                      <MealTotalDisclosure
                        totals={summary.projectedTotals}
                        foods={projectedFoods}
                        projected
                      />
                    ) : null}
                  </div>
                ) : null}

                {foods.length === 0 ? (
                  <p className="px-3 py-2 text-xs text-muted-foreground">
                    No portions yet.
                  </p>
                ) : (
                  <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
                    {foods.map((food) => {
                      const status = resolveFoodStatus(food);
                      return (
                        <li key={diaryFoodKey(food)} className="px-3 py-2.5">
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0 flex-1">
                              <Row align="center" gap="xs" wrap>
                                <span
                                  className={cn(
                                    "text-sm font-medium break-words text-foreground-strong",
                                    status === "skipped" && "line-through",
                                  )}
                                >
                                  <FoodTitleLink food={food} />
                                </span>
                                <Badge variant="secondary" size="xs">
                                  {sourceBadgeLabel(food)}
                                </Badge>
                                {status !== "logged" ? (
                                  <Badge
                                    variant={statusBadgeVariant(status)}
                                    size="xs"
                                  >
                                    {DIARY_STATUS_LABELS[status]}
                                  </Badge>
                                ) : null}
                                {food.isEstimate ? (
                                  <Badge variant="outline" size="xs">
                                    Est.
                                  </Badge>
                                ) : null}
                              </Row>
                              <div className="mt-0.5 font-mono text-2xs text-muted-foreground tabular-nums">
                                <MealMacroInline
                                  nutrition={food.totals.nutrition}
                                />
                              </div>
                            </div>

                            <Row align="center" gap="xs" className="shrink-0">
                              <FoodAmountReadout
                                amount={food.amount}
                                estimate={food}
                              />
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-sm"
                                className="size-7 text-muted-foreground hover:text-foreground"
                                aria-label={`Edit ${food.name} portion for ${member.name}`}
                                onClick={() => onEditFood(food)}
                              >
                                <EditIcon className="size-3.5" />
                              </Button>
                            </Row>
                          </div>

                          <Disclosure
                            summary="Nutrition source and actions"
                            keepFolded
                            className="mt-1.5 text-2xs"
                          >
                            <div className="mt-2 flex flex-col gap-2.5 border-t border-border pt-2.5">
                              <Description size="xs">
                                {food.nutritionProvenance && (
                                  <span className="block font-medium">
                                    <ShortcodeProse>
                                      {foodNutritionSource(
                                        food.nutritionProvenance,
                                      )}
                                    </ShortcodeProse>
                                  </span>
                                )}
                                {sourceEstimateCopy(food)}
                                {food.intakeSource === "planned_elapsed"
                                  ? " Counted as eaten after the meal’s usual time. Change the status below if needed."
                                  : food.intakeSource === "legacy_inferred"
                                    ? " Meal timing determines the status of this older entry."
                                    : null}
                              </Description>
                              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                                {(
                                  [
                                    "kcal",
                                    "protein",
                                    "carbs",
                                    "fat",
                                    "fiber",
                                  ] as const
                                ).map((key) => (
                                  <div key={key}>
                                    <span className="text-xs capitalize">
                                      {key === "kcal" ? "Calories" : key}
                                    </span>
                                    <EstimateEvidence
                                      estimate={food.totals.nutrition[key]}
                                      unit={key === "kcal" ? "kcal" : "g"}
                                    />
                                  </div>
                                ))}
                              </div>
                              <Row gap="xs" wrap>
                                {(
                                  ["logged", "planned", "skipped"] as const
                                ).map((intent) => (
                                  <Button
                                    key={intent}
                                    size="xs"
                                    variant={
                                      status === intent
                                        ? "secondary"
                                        : "outline"
                                    }
                                    aria-pressed={status === intent}
                                    disabled={
                                      update.isPending || status === intent
                                    }
                                    onClick={() =>
                                      update.mutate(
                                        food.sourceKind === "recipe"
                                          ? {
                                              entryKind: "recipePortion",
                                              mealId: food.meal.id,
                                              mealRecipeId: food.mealRecipeId,
                                              ledgerPartyId: member.id,
                                              intakeIntent: intent,
                                            }
                                          : {
                                              entryKind: "food",
                                              mealId: food.meal.id,
                                              id: food.id,
                                              intakeIntent: intent,
                                            },
                                      )
                                    }
                                  >
                                    {intent === "logged"
                                      ? "Eaten"
                                      : intent === "planned"
                                        ? "Planned"
                                        : "Skipped"}
                                  </Button>
                                ))}
                              </Row>
                              {food.amount &&
                                !hasKnownEstimate(food.totals.nutrition.kcal) &&
                                food.sourceKind !== "manual" && (
                                  <Description size="xs">
                                    Calories unavailable for this amount.{" "}
                                    <FoodNutritionFixLink
                                      fix={
                                        food.sourceKind === "recipe"
                                          ? food.grams == null
                                            ? {
                                                kind: "batch",
                                                mealId: food.sourceMealId,
                                              }
                                            : {
                                                kind: "recipe",
                                                recipeId: food.recipeId,
                                              }
                                          : food.sourceKind === "product"
                                            ? {
                                                kind: "product",
                                                productId: food.productId,
                                              }
                                            : {
                                                kind: "ingredient",
                                                ingredientId: food.ingredientId,
                                              }
                                      }
                                    />
                                  </Description>
                                )}
                              <MealNutritionEstimates totals={food.totals} />
                              <Row gap="xs" wrap>
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="outline"
                                  onClick={() => onEditFood(food)}
                                >
                                  <EditIcon className="size-3" />
                                  {food.sourceKind === "recipe"
                                    ? "Adjust portion"
                                    : "Edit amount"}
                                </Button>
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="outline"
                                  onClick={() => onTransferFood(food, "move")}
                                >
                                  Move
                                </Button>
                                {food.sourceKind !== "recipe" && (
                                  <Button
                                    type="button"
                                    size="xs"
                                    variant="outline"
                                    onClick={() => onTransferFood(food, "copy")}
                                  >
                                    Copy
                                  </Button>
                                )}
                                {food.sourceKind === "recipe" ? (
                                  <Button
                                    type="button"
                                    size="xs"
                                    variant="outline"
                                    onClick={() => onBalanceRecipe(food)}
                                  >
                                    <AdjustIcon className="size-3" />
                                    Balance both budgets
                                  </Button>
                                ) : null}
                                {food.sourceKind !== "recipe" &&
                                partner &&
                                onCopyToPartner ? (
                                  <Button
                                    type="button"
                                    size="xs"
                                    variant="outline"
                                    onClick={() => onCopyToPartner(food)}
                                  >
                                    <PeopleIcon className="size-3" />
                                    Log for {partner.name} too
                                  </Button>
                                ) : null}
                                {food.sourceKind !== "recipe" ? (
                                  <Button
                                    type="button"
                                    size="xs"
                                    variant="ghost"
                                    onClick={() => onRemoveFood(food)}
                                  >
                                    <DeleteIcon className="size-3" />
                                    Remove
                                  </Button>
                                ) : null}
                                {food.sourceKind === "recipe" &&
                                food.sourceMealId !== food.meal.id ? (
                                  <Link
                                    {...entityDetailLink(
                                      "meal",
                                      food.sourceMealId,
                                    )}
                                    className="inline-flex items-center px-2 py-1 text-2xs text-link hover:underline"
                                  >
                                    Source batch meal
                                  </Link>
                                ) : null}
                              </Row>
                            </div>
                          </Disclosure>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </SunroomSheet>
            );
          })
        )}

        {dayMeals.length > 0 && missingQuickSlots.length > 0 ? (
          <Row gap="xs" align="center" wrap className="pt-1">
            <span className="text-2xs text-muted-foreground">Quick add:</span>
            {missingQuickSlots.map((slot) => {
              const Icon = mealTypeIcon(slot);
              return (
                <Button
                  key={slot}
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => onAddToSlot(slot)}
                >
                  <Icon className="size-3" />+ {MEAL_TYPE_LABELS[slot]}
                </Button>
              );
            })}
          </Row>
        ) : null}
      </Stack>
    </section>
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
