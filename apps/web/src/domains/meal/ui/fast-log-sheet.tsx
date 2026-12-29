import type {
  DiaryFoodDraft,
  DiaryLogInput,
  DiaryRecentFood,
  DiaryRecipeSuggestion,
} from "@cubby/schemas/diary";
import { fieldEnvelopeFor, fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  parseShortcodeFor,
  type IngredientShortcode,
  type LedgerPartyShortcode,
  type MealRecipeId,
  type MealShortcode,
  type ProductShortcode,
  type RecipeShortcode,
} from "@cubby/schemas/identifiers";
import {
  saveMealFoodInput,
  type MealFoodAmount,
  type MealFoodNutrients,
  type MealNutritionFood,
  type SaveMealFoodInput,
} from "@cubby/schemas/meal";
import {
  defaultSlotForHour,
  MEAL_TYPE_LABELS,
  mealTypeValues,
  type MealType,
} from "@cubby/schemas/meal-classification";
import { hasKnownEstimate } from "@cubby/schemas/nutrition";
import type { productLookupUpcOut } from "@cubby/schemas/product";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { countLabel } from "@cubby/schemas/values/pluralize";
import {
  skipToken,
  useMutation,
  useQueries,
  useQuery,
} from "@tanstack/react-query";
import { cn } from "cn";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import type { z } from "zod";

import type { ListRowOf } from "~/entity/display/list-renderer-types";
import { entityDetailFor } from "~/entity/entity-detail";
import { entityListFor } from "~/entity/entity-list";
import { EntityReferencePicker } from "~/entity/picker/entity-reference-picker";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { diary } from "~/integrations/tanstack-query/generated/domains/diary.gen";
import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { product as productOps } from "~/integrations/tanstack-query/generated/domains/product.gen";
import { barcodeForLookup } from "~/lib/barcode";
import { formatCalendarDay } from "~/lib/date-format";
import { householdHour, shiftPlainDate } from "~/lib/household-date";
import { calculateFoodAmount } from "~/lib/meal-food-nutrition";
import { formatCount } from "~/lib/number-format";
import { aggregateEstimates } from "~/lib/nutrition-estimates";
import { formatYieldContainersLabel } from "~/lib/preparation-yield";
import {
  getAllUnitMappingsFromProduct,
  getIngredientMappings,
} from "~/lib/unit-mapping-utils";
import { draftNumber, numberDraft, NumberInput } from "~/ui/forms/number-input";
import { ActivityIcon } from "~/ui/icons/activity.gen";
import { AddPhotoIcon } from "~/ui/icons/add-photo.gen";
import { AddIcon } from "~/ui/icons/add.gen";
import { AiIcon } from "~/ui/icons/ai.gen";
import { CaloriesIcon } from "~/ui/icons/calories.gen";
import { CameraIcon } from "~/ui/icons/camera.gen";
import { CookIcon } from "~/ui/icons/cook.gen";
import { DeleteIcon } from "~/ui/icons/delete.gen";
import { HistoryIcon } from "~/ui/icons/history.gen";
import { LabelsIcon } from "~/ui/icons/labels.gen";
import { PeopleIcon } from "~/ui/icons/people.gen";
import { SearchIcon } from "~/ui/icons/search.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Description } from "~/ui/primitives/description";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { showErrorToast } from "~/ui/primitives/error-toast";
import { Input } from "~/ui/primitives/input";
import { Label } from "~/ui/primitives/label";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Textarea } from "~/ui/primitives/textarea";
import { Overlay } from "~/ui/surfaces/overlay";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  computeBudgetImpact,
  deltaFromTotals,
  pointDelta,
  impliedMacroKcal,
  mealChoiceLabel,
  parseVoiceOrTextFoodEstimate,
  repeatFoodEvidence,
  scaleFoodNutrients,
  sortMealsChronologically,
  type BudgetDelta,
  type DiaryPersonBudget,
  type ParsedFoodDraft,
} from "./diary-model";
import { DiaryRecipeSuggestions, DiarySuggestions } from "./diary-suggestions";
import {
  FoodAmountEditor,
  foodAmountUnits,
  formatFoodAmount,
  nutritionDisplaySource,
  productFoodDefault,
} from "./food-amount-editor";
import { BudgetImpactValue, SpokenMeasure } from "./meal-contributions";
import {
  amountRange,
  MEAL_MEASURE_ICONS,
  mealEstimateText,
} from "./meal-measurement";
import {
  RecipeLogEditor,
  recentPreparationText,
  recipePreparationChoices,
} from "./recipe-log-editor";
import type { DiaryPreparationTarget } from "./shared-portion-balancer";
import { UsdaQuickLog, type UsdaLogFood } from "./usda-quick-log";
import { useInvalidateMeals } from "./use-meal-mutations";

export type FastLogMode =
  | "recent"
  | "quick"
  | "barcode"
  | "photo"
  | "voice"
  | "leftovers";

const FAST_LOG_TABS: readonly {
  id: FastLogMode;
  label: string;
}[] = [
  { id: "recent", label: "Search" },
  { id: "quick", label: "Quick macros" },
  { id: "barcode", label: "Barcode" },
  { id: "photo", label: "Photo" },
  { id: "voice", label: "Voice" },
  { id: "leftovers", label: "Leftovers" },
];

type ProductLookupUpcOut = z.output<typeof productLookupUpcOut>;
type MealDayOption = MealNutritionFood["meal"];

type WhoSelection = LedgerPartyShortcode | "both";
type LogFood = DiaryLogInput["entries"][number];

type BrowserBarcodeResult = { rawValue?: string };
type BrowserBarcodeDetector = {
  detect: (source: HTMLVideoElement) => Promise<BrowserBarcodeResult[]>;
};
type BrowserBarcodeDetectorCtor = new (options?: {
  formats?: string[];
}) => BrowserBarcodeDetector;

type BrowserSpeechAlternative = { transcript: string };
type BrowserSpeechResult = {
  0?: BrowserSpeechAlternative;
  isFinal?: boolean;
};
type BrowserSpeechEvent = {
  results: ArrayLike<BrowserSpeechResult>;
};
type BrowserSpeechRecognition = EventTarget & {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  start: () => void;
  stop: () => void;
};
type BrowserSpeechCtor = new () => BrowserSpeechRecognition;

function getSpeechRecognitionCtor(): BrowserSpeechCtor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    SpeechRecognition?: BrowserSpeechCtor;
    webkitSpeechRecognition?: BrowserSpeechCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

function getBarcodeDetectorCtor(): BrowserBarcodeDetectorCtor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    BarcodeDetector?: BrowserBarcodeDetectorCtor;
  };
  return win.BarcodeDetector ?? null;
}

const PARTNER_SCALE_PRESETS = [0.5, 0.75, 1, 1.25, 1.5] as const;

export function FastLogSheet({
  open,
  date,
  initialMode = "recent",
  initialMealId = null,
  initialMealType = null,
  initialWho,
  dayMeals,
  budgets,
  onClose,
  onOpenBalancer,
}: {
  open: boolean;
  date: string;
  initialMode?: FastLogMode;
  initialMealId?: MealShortcode | null;
  initialMealType?: MealType | null;
  initialWho: WhoSelection;
  dayMeals: readonly MealDayOption[];
  budgets: readonly DiaryPersonBudget[];
  onClose: () => void;
  onOpenBalancer: (target: DiaryPreparationTarget) => void;
}) {
  if (!open) return null;
  return (
    <FastLogSheetContent
      key={`${date}:${initialMode}:${initialMealId ?? "new"}:${initialMealType ?? "auto"}:${initialWho}`}
      date={date}
      initialMode={initialMode}
      initialMealId={initialMealId}
      initialMealType={initialMealType}
      initialWho={initialWho}
      dayMeals={dayMeals}
      budgets={budgets}
      onClose={onClose}
      onOpenBalancer={onOpenBalancer}
    />
  );
}

function FastLogSheetContent({
  date,
  initialMode,
  initialMealId,
  initialMealType,
  initialWho,
  dayMeals,
  budgets,
  onClose,
  onOpenBalancer,
}: Omit<Parameters<typeof FastLogSheet>[0], "open">) {
  const invalidate = useInvalidateMeals();
  const [recipePending, setRecipePending] = useState(false);
  const [recipePick, setRecipePick] = useState<{
    id: RecipeShortcode;
    name: string;
    suggestion?: DiaryRecipeSuggestion;
  } | null>(null);
  const [mode, setMode] = useState<FastLogMode>(initialMode ?? "recent");
  const sortedDayMeals = useMemo(
    () => sortMealsChronologically(dayMeals),
    [dayMeals],
  );
  const [selectedMealId, setSelectedMealId] = useState<MealShortcode | "new">(
    () => {
      if (initialMealId) return initialMealId;
      const slot = initialMealType ?? defaultSlotForHour(householdHour());
      return (
        sortedDayMeals.find((m) => fieldValueOf(m.fields.mealType) === slot)
          ?.id ?? "new"
      );
    },
  );
  const [newSlotType, setNewSlotType] = useState<MealType>(
    () => initialMealType ?? defaultSlotForHour(householdHour()),
  );
  const [who, setWho] = useState<WhoSelection>(() => {
    if (initialWho === "both" && budgets.length > 1) return "both";
    if (
      initialWho !== "both" &&
      budgets.some((b) => b.eater.id === initialWho)
    ) {
      return initialWho;
    }
    return budgets[0]?.eater.id ?? "both";
  });
  const [partnerScale, setPartnerScale] = useState<number>(1);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const pendingSave = useRef(false);

  const recentWindowQuery = useQuery({
    ...meal.getByDateRange.queryOptions({
      from: shiftPlainDate(date, -21),
      to: date,
    }),
    enabled: mode === "leftovers",
  });

  const saveFood = useMutation(meal.saveFoods.mutationOptions());
  const logSlot = useMutation(diary.log.mutationOptions());

  const targetBudgets = useMemo(() => {
    if (who === "both") return budgets;
    const match = budgets.find((b) => b.eater.id === who);
    return match ? [match] : budgets.slice(0, 1);
  }, [who, budgets]);

  const primaryEaterId = who === "both" ? budgets[0]?.eater.id : who;
  const recentFoodsQuery = useQuery({
    ...diary.recentFoods.queryOptions({ ledgerPartyId: primaryEaterId, date }),
    enabled: mode === "recent",
  });

  const selectedMeal = sortedDayMeals.find(
    (entry) => entry.id === selectedMealId,
  );
  const selectedMealType = selectedMeal
    ? fieldValueOf(selectedMeal.fields.mealType)
    : null;
  const suggestionSlot =
    selectedMealId === "new" || !selectedMeal ? newSlotType : selectedMealType;
  const suggestions = useQueries({
    queries: targetBudgets.flatMap(({ eater }) =>
      suggestionSlot
        ? [
            {
              ...diary.suggestions.queryOptions({
                ledgerPartyId: eater.id,
                mealType: suggestionSlot,
                date,
              }),
              enabled: mode === "recent",
            },
          ]
        : [],
    ),
  });

  const suggestedProducts = new Set<ProductShortcode>();
  const suggestedIngredients = new Set<IngredientShortcode>();
  for (const query of suggestions) {
    for (const { source } of query.data?.foods ?? []) {
      if (source.sourceKind === "product")
        suggestedProducts.add(source.productId);
      if (source.sourceKind === "ingredient")
        suggestedIngredients.add(source.ingredientId);
    }
  }

  const productCuePlan = entityListFor("product").selectedListQueryPlan({
    filters: { ids: [...suggestedProducts].sort() },
    pagination: { pageIndex: 0, pageSize: suggestedProducts.size },
    fields: ["brandName"],
    includeCount: false,
    includeActions: false,
    includeSummaries: false,
  });
  const ingredientCuePlan = entityListFor("ingredient").selectedListQueryPlan({
    filters: { ids: [...suggestedIngredients].sort() },
    pagination: { pageIndex: 0, pageSize: suggestedIngredients.size },
    fields: ["derivedFromIngredientId"],
    includeCount: false,
    includeActions: false,
    includeSummaries: false,
  });
  const productCues = useQuery({
    queryKey: productCuePlan.queryKey,
    meta: productCuePlan.meta,
    queryFn: ({ signal }) => productCuePlan.execute(signal),
    enabled: mode === "recent" && suggestedProducts.size > 0,
  });
  const ingredientCues = useQuery({
    queryKey: ingredientCuePlan.queryKey,
    meta: ingredientCuePlan.meta,
    queryFn: ({ signal }) => ingredientCuePlan.execute(signal),
    enabled: mode === "recent" && suggestedIngredients.size > 0,
  });
  const foodCues = new Map<string, string>();
  for (const record of productCues.data?.items ?? []) {
    const envelope = fieldEnvelopeFor(record, "brandName");
    const brand = envelope && fieldValueOf(envelope);
    if (typeof brand === "string" && brand) foodCues.set(record.id, brand);
  }
  for (const record of ingredientCues.data?.items ?? []) {
    const parent = fieldEnvelopeFor(record, "derivedFromIngredientId");
    if (parent && fieldValueOf(parent))
      foodCues.set(record.id, "Derived ingredient");
  }

  const suggestedRecipes = new Map<RecipeShortcode, DiaryRecipeSuggestion>();
  suggestions.forEach(({ data }) => {
    for (const recipe of data?.recipeSuggestions ?? []) {
      if (!suggestedRecipes.has(recipe.recipeId))
        suggestedRecipes.set(recipe.recipeId, recipe);
    }
  });
  const openRecipe = (id: RecipeShortcode, name: string) => {
    if (!pendingSave.current)
      setRecipePick({ id, name, suggestion: suggestedRecipes.get(id) });
  };

  /** Save one food input for either the selected member or both members. */
  const saveForSelectedEaters = useCallback(
    async (
      buildInput: (
        eaterId: LedgerPartyShortcode,
        scale: number,
      ) => LogFood | LogFood[],
      successLabel: string,
      onlyFor?: LedgerPartyShortcode,
    ) => {
      if (pendingSave.current) return false;
      const saveBudgets = onlyFor
        ? targetBudgets.filter(({ eater }) => eater.id === onlyFor)
        : targetBudgets;
      if (saveBudgets.length === 0) {
        toast.error("No household member is available to log for.");
        return false;
      }
      pendingSave.current = true;
      setIsSubmitting(true);
      try {
        const entries = saveBudgets.flatMap(({ eater }, i) => {
          const payload = buildInput(eater.id, i === 0 ? 1 : partnerScale);
          return Array.isArray(payload) ? payload : [payload];
        });
        if (
          selectedMealId === "new" ||
          (selectedMealType &&
            entries.some((entry) => entry.sourceKind === "usda"))
        ) {
          const result = await logSlot.mutateAsync({
            date,
            mealType: selectedMealType ?? newSlotType,
            targetMealId: selectedMealId === "new" ? undefined : selectedMealId,
            entries,
          });
          setSelectedMealId(result.mealId);
        } else {
          await saveFood.mutateAsync({
            entries: entries.map((entry) => ({
              ...entry,
              mealId: selectedMealId,
            })),
          });
        }
        invalidate();
        toast.success(
          saveBudgets.length > 1 || onlyFor
            ? `${successLabel} logged for ${saveBudgets.map((b) => b.eater.name).join(" & ")}`
            : `${successLabel} logged`,
        );
        return true;
      } catch (error) {
        showErrorToast(error);
        return false;
      } finally {
        pendingSave.current = false;
        setIsSubmitting(false);
      }
    },
    [
      targetBudgets,
      selectedMealId,
      newSlotType,
      selectedMealType,
      date,
      logSlot,
      partnerScale,
      saveFood,
      invalidate,
    ],
  );

  const selectedMealLabel = useMemo(() => {
    if (selectedMealId === "new") {
      return `New ${MEAL_TYPE_LABELS[newSlotType].toLowerCase()}`;
    }
    const found = sortedDayMeals.find((m) => m.id === selectedMealId);
    return found ? mealChoiceLabel(found) : "Meal";
  }, [selectedMealId, newSlotType, sortedDayMeals]);

  if (recipePick) {
    return (
      <Overlay
        open
        placement="panel"
        size="lg"
        onOpenChange={(next) => {
          if (!next && !recipePending) setRecipePick(null);
        }}
        title="Log recipe"
        description={`${formatCalendarDay(date, "weekdayMonthDay")} · ${selectedMealLabel}`}
      >
        <RecipeLogEditor
          recipeId={recipePick.id}
          name={recipePick.name}
          recentPreparation={recipePick.suggestion?.recentPreparation}
          recentPreparations={recipePick.suggestion?.recentPreparations}
          fallbackAmount={recipePick.suggestion?.usualAmount}
          date={date}
          mealType={
            selectedMealId === "new" ? newSlotType : (suggestionSlot ?? null)
          }
          targetMealId={selectedMealId !== "new" ? selectedMealId : undefined}
          eaters={targetBudgets.map(({ eater }) => eater)}
          onSaved={(mealId) => {
            setSelectedMealId(mealId);
            setRecipePick(null);
          }}
          onPendingChange={setRecipePending}
          onCancel={() => setRecipePick(null)}
        />
      </Overlay>
    );
  }

  return (
    <Overlay
      open
      placement="panel"
      size="lg"
      onOpenChange={(next) => {
        if (!next && !isSubmitting) onClose();
      }}
      title="Log food"
      description={`${formatCalendarDay(date, "weekdayMonthDay")} · ${selectedMealLabel}`}
    >
      <Stack gap="md">
        {/* Target meal + member context bar */}
        <fieldset
          disabled={isSubmitting}
          className="flex min-w-0 flex-col gap-2 border-b border-border pb-3"
        >
          <div className="flex flex-col gap-1.5">
            <span className="text-2xs font-medium text-muted-foreground">
              Meal slot
            </span>
            <Row gap="xs" wrap align="center">
              {sortedDayMeals.map((m) => (
                <Button
                  key={m.id}
                  type="button"
                  size="xs"
                  variant={selectedMealId === m.id ? "default" : "outline"}
                  onClick={() => setSelectedMealId(m.id)}
                >
                  {mealChoiceLabel(m)}
                </Button>
              ))}
              <Button
                type="button"
                size="xs"
                variant={selectedMealId === "new" ? "default" : "outline"}
                onClick={() => setSelectedMealId("new")}
              >
                <AddIcon className="size-3" />
                New slot
              </Button>
            </Row>
            {selectedMealId === "new" ? (
              <Row gap="xs" wrap className="mt-1">
                {mealTypeValues.map((slot) => (
                  <Button
                    key={slot}
                    type="button"
                    size="xs"
                    variant={newSlotType === slot ? "default" : "outline"}
                    aria-pressed={newSlotType === slot}
                    onClick={() => setNewSlotType(slot)}
                  >
                    {MEAL_TYPE_LABELS[slot]}
                  </Button>
                ))}
              </Row>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline-soft pt-2.5">
            <Row align="center" gap="xs" wrap>
              <span className="text-2xs font-medium text-muted-foreground">
                Logging for
              </span>
              {budgets.map((b) => (
                <Button
                  key={b.eater.id}
                  type="button"
                  size="xs"
                  variant={who === b.eater.id ? "default" : "outline"}
                  onClick={() => setWho(b.eater.id)}
                >
                  {b.eater.name}
                </Button>
              ))}
              {budgets.length > 1 ? (
                <Button
                  type="button"
                  size="xs"
                  variant={who === "both" ? "default" : "outline"}
                  onClick={() => setWho("both")}
                >
                  <PeopleIcon className="size-3" />
                  Both
                </Button>
              ) : null}
            </Row>

            {who === "both" && budgets.length > 1 && mode !== "barcode" ? (
              <Row align="center" gap="xs" wrap>
                <span className="text-2xs text-muted-foreground">
                  {budgets[1]!.eater.name} portion:
                </span>
                {PARTNER_SCALE_PRESETS.map((scale) => (
                  <button
                    key={scale}
                    type="button"
                    onClick={() => setPartnerScale(scale)}
                    className={cn(
                      "rounded-chip border px-1.5 py-0.5 font-mono text-2xs tabular-nums transition-colors",
                      partnerScale === scale
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border bg-sheet text-foreground-secondary hover:bg-well",
                    )}
                  >
                    {scale}×
                  </button>
                ))}
              </Row>
            ) : null}
          </div>
        </fieldset>

        {/* Fast-log mode switcher */}
        <fieldset
          aria-label="Logging method"
          className="flex min-w-0 flex-wrap gap-1 rounded-control border border-border bg-well p-1"
        >
          {FAST_LOG_TABS.map((tab) => {
            const active = mode === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                aria-pressed={active}
                disabled={isSubmitting}
                onClick={() => setMode(tab.id)}
                className={cn(
                  "min-h-8 flex-1 rounded-[calc(var(--brand-radius-control)-2px)] px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors",
                  active
                    ? "bg-sheet text-foreground-strong shadow-[var(--shadow-sheet)]"
                    : "text-foreground-secondary hover:text-foreground",
                )}
              >
                {tab.label}
              </button>
            );
          })}
        </fieldset>

        {/* Mode panel body */}
        <div hidden={mode !== "recent"}>
          <RecentAndSearchPanel
            recentFoods={recentFoodsQuery.data}
            isLoading={recentFoodsQuery.isLoading}
            loadError={recentFoodsQuery.error}
            onRetry={() => void recentFoodsQuery.refetch()}
            eaters={targetBudgets.map(({ eater }) => eater)}
            mealType={suggestionSlot ?? undefined}
            isSubmitting={isSubmitting}
            suggestedRecipes={suggestedRecipes}
            foodCues={foodCues}
            suggestions={suggestions.map((query, index) => {
              const member = targetBudgets[index]?.eater;
              if (!member) return null;
              if (query.isError) {
                return (
                  <InlineLoadFailure
                    key={member.id}
                    title="Could not load suggestions"
                    error={query.error}
                    onRetry={() => void query.refetch()}
                  />
                );
              }
              return (
                <DiarySuggestions
                  key={`${member.id}:${suggestionSlot}`}
                  data={query.data}
                  foodCues={foodCues}
                  isLoading={query.isLoading}
                  isSubmitting={isSubmitting}
                  memberName={member.name}
                  maxEntries={64}
                  onSave={(items) =>
                    saveForSelectedEaters(
                      (eaterId) => {
                        return items.map(({ draft, amount }): LogFood => {
                          const nextAmount =
                            amount ??
                            (draft.sourceKind === "manual"
                              ? null
                              : draft.amount);
                          const evidence = draft.evidence;
                          const repeated =
                            evidence &&
                            (draft.amount?.value !== nextAmount?.value ||
                              draft.amount?.unit !== nextAmount?.unit)
                              ? evidence.name ||
                                evidence.estimate ||
                                evidence.fdcId
                                ? {
                                    name: evidence.name,
                                    estimate: evidence.estimate,
                                    fdcId: evidence.fdcId,
                                  }
                                : undefined
                              : evidence;
                          if (draft.sourceKind === "manual") {
                            const scale =
                              amount &&
                              draft.amount &&
                              amount.unit === draft.amount.unit
                                ? amount.value / draft.amount.value
                                : 1;
                            return {
                              ...draft,
                              portionDescription:
                                draft.amount?.value === amount?.value &&
                                draft.amount?.unit === amount?.unit
                                  ? draft.portionDescription
                                  : undefined,
                              evidence: repeated,
                              amount,
                              ledgerPartyId: eaterId,
                              nutrients: scaleFoodNutrients(
                                draft.nutrients,
                                scale,
                              ),
                            };
                          }
                          return {
                            ...draft,
                            evidence: repeated,
                            ledgerPartyId: eaterId,
                            amount: amount ?? draft.amount,
                          };
                        });
                      },
                      "Foods",
                      member.id,
                    )
                  }
                />
              );
            })}
            onPickUsda={(food, name) =>
              saveForSelectedEaters(
                (eaterId, scale) => scaleUsdaFood(food, eaterId, scale),
                name,
              )
            }
            onRepeatManual={(item, source, amounts) =>
              saveForSelectedEaters((eaterId) => {
                const amount = amounts.get(eaterId) ?? null;
                const scale =
                  amount && item.amount && amount.unit === item.amount.unit
                    ? amount.value / item.amount.value
                    : 1;
                const sameAmount =
                  amount?.value === item.amount?.value &&
                  amount?.unit === item.amount?.unit;
                return {
                  sourceKind: "manual",
                  ledgerPartyId: eaterId,
                  name: item.name,
                  fdcId: source.fdcId,
                  portionDescription: sameAmount
                    ? source.portionDescription
                    : undefined,
                  amount,
                  nutrients: scaleFoodNutrients(source.nutrients, scale),
                  evidence: repeatFoodEvidence(item.evidence, sameAmount),
                  isEstimate: item.isEstimate,
                };
              }, item.name)
            }
            onPickProduct={(productId, productName, amountsByEater, repeat) =>
              saveForSelectedEaters((eaterId) => {
                const amount = amountsByEater.get(eaterId);
                if (!amount) return [];
                return {
                  ledgerPartyId: eaterId,
                  sourceKind: "product",
                  productId,
                  amount,
                  isEstimate: repeat?.isEstimate ?? false,
                  evidence: repeatFoodEvidence(
                    repeat?.evidence,
                    amount.value === repeat?.amount?.value &&
                      amount.unit === repeat?.amount?.unit,
                  ),
                };
              }, productName)
            }
            onPickIngredient={(
              ingredientId,
              ingredientName,
              amountsByEater,
              repeat,
            ) =>
              saveForSelectedEaters((eaterId) => {
                const amount = amountsByEater.get(eaterId);
                if (!amount) return [];
                return {
                  ledgerPartyId: eaterId,
                  sourceKind: "ingredient",
                  ingredientId,
                  amount,
                  isEstimate: repeat?.isEstimate ?? false,
                  evidence: repeatFoodEvidence(
                    repeat?.evidence,
                    amount.value === repeat?.amount?.value &&
                      amount.unit === repeat?.amount?.unit,
                  ),
                };
              }, ingredientName)
            }
            onPickRecipe={openRecipe}
          />
        </div>

        {mode === "quick" ? (
          <QuickMacrosPanel
            defaultLabel={`Quick macros · ${selectedMealLabel}`}
            targetBudgets={targetBudgets}
            partnerScale={partnerScale}
            isSubmitting={isSubmitting}
            onSave={(draft) => {
              void saveForSelectedEaters(
                (eaterId, scale) => ({
                  ledgerPartyId: eaterId,
                  sourceKind: "manual",
                  name: draft.name,
                  amount: null,
                  nutrients: scaleManualNutrients(draft.nutrients, scale),
                  isEstimate: draft.isEstimate,
                }),
                draft.name,
              ).then((saved) => {
                if (saved) onClose();
              });
            }}
          />
        ) : null}

        {mode === "barcode" ? (
          <BarcodeLogPanel
            targetBudgets={targetBudgets}
            mealType={suggestionSlot ?? undefined}
            isSubmitting={isSubmitting}
            onLogProduct={(productId, productName, amountsByEater) => {
              void saveForSelectedEaters((eaterId) => {
                const amount = amountsByEater.get(eaterId);
                if (!amount) return [];
                return {
                  ledgerPartyId: eaterId,
                  sourceKind: "product",
                  productId,
                  amount,
                  isEstimate: false,
                };
              }, productName).then((saved) => {
                if (saved) onClose();
              });
            }}
          />
        ) : null}

        {mode === "photo" ? (
          <PhotoEstimatePanel
            targetBudgets={targetBudgets}
            partnerScale={partnerScale}
            isSubmitting={isSubmitting}
            onSaveItems={async (items) => {
              if (await saveMultipleDrafts(items, saveForSelectedEaters))
                onClose();
            }}
          />
        ) : null}

        {mode === "voice" ? (
          <VoiceEstimatePanel
            targetBudgets={targetBudgets}
            partnerScale={partnerScale}
            isSubmitting={isSubmitting}
            onSaveItems={async (items) => {
              if (await saveMultipleDrafts(items, saveForSelectedEaters))
                onClose();
            }}
          />
        ) : null}

        {mode === "leftovers" ? (
          <LeftoversQuickPanel
            date={date}
            recentMeals={recentWindowQuery.data}
            isLoading={recentWindowQuery.isLoading}
            loadError={recentWindowQuery.error}
            onRetry={() => void recentWindowQuery.refetch()}
            isSubmitting={isSubmitting}
            onOpenBalancer={(choice) => {
              if (pendingSave.current) return;
              const destination =
                selectedMealId === "new"
                  ? { targetSlot: { date, mealType: newSlotType } }
                  : { targetMealId: selectedMealId };
              onClose();
              onOpenBalancer({ ...choice, ...destination });
            }}
          />
        ) : null}
      </Stack>
    </Overlay>
  );
}

// ── Shared helpers ───────────────────────────────────────────────────────────

function scaleManualNutrients(
  nutrients: MealFoodNutrients,
  scale: number,
): MealFoodNutrients {
  if (scale === 1) return nutrients;
  const out: MealFoodNutrients = {};
  for (const [key, value] of Object.entries(nutrients)) {
    if (typeof value === "number" && Number.isFinite(value)) {
      out[key as keyof MealFoodNutrients] = Math.round(value * scale * 10) / 10;
    }
  }
  return out;
}

function buildNutrientsFromDraft(draft: ParsedFoodDraft): MealFoodNutrients {
  const out: MealFoodNutrients = {};
  const assign = (
    key: "kcal" | "protein" | "carbs" | "fat" | "fiber",
    text: string,
  ) => {
    const n = Number(text.trim());
    if (text.trim() !== "" && Number.isFinite(n) && n >= 0) {
      out[key] = n;
    }
  };
  assign("kcal", draft.kcal);
  assign("protein", draft.protein);
  assign("carbs", draft.carbs);
  assign("fat", draft.fat);
  assign("fiber", draft.fiber);
  return out;
}

function hasDraftNutrients(draft: ParsedFoodDraft): boolean {
  return Object.keys(buildNutrientsFromDraft(draft)).length > 0;
}

function isLoggableDraft(draft: ParsedFoodDraft): boolean {
  return (
    draft.name.trim().length > 0 &&
    hasDraftNutrients(draft) &&
    (draft.amount == null ||
      (Number.isFinite(draft.amount.value) && draft.amount.value > 0))
  );
}

function scaleUsdaFood(
  food: UsdaLogFood,
  ledgerPartyId: LedgerPartyShortcode,
  scale: number,
): LogFood {
  const serving = food.evidence?.serving;
  return {
    ...food,
    ledgerPartyId,
    amount: { ...food.amount, value: food.amount.value * scale },
    evidence:
      serving && scale !== 1
        ? {
            ...food.evidence,
            serving: { ...serving, value: serving.value * scale },
          }
        : food.evidence,
  };
}

async function saveMultipleDrafts(
  items: readonly ParsedFoodDraft[],
  saveForSelectedEaters: (
    buildInput: (
      eaterId: LedgerPartyShortcode,
      scale: number,
    ) => DiaryFoodDraft | DiaryFoodDraft[],
    successLabel: string,
  ) => Promise<boolean>,
) {
  return saveForSelectedEaters(
    (eaterId, scale) =>
      items.map((item): DiaryFoodDraft => ({
        ledgerPartyId: eaterId,
        sourceKind: "manual",
        name: item.name.trim(),
        amount: item.amount
          ? {
              value: item.amount.value * scale,
              unit: item.amount.unit,
            }
          : null,
        nutrients: scaleManualNutrients(buildNutrientsFromDraft(item), scale),
        isEstimate: item.isEstimate,
      })),
    items.length === 1 ? items[0]!.name.trim() || "Estimate" : "Foods",
  );
}

function LiveBudgetImpactStrip({
  targetBudgets,
  baseDelta,
  partnerScale = 1,
  memberDeltas,
}: {
  targetBudgets: readonly DiaryPersonBudget[];
  baseDelta?: BudgetDelta | null;
  partnerScale?: number;
  memberDeltas?: ReadonlyMap<LedgerPartyShortcode, BudgetDelta>;
}) {
  if (targetBudgets.length === 0 || (!baseDelta && !memberDeltas?.size)) {
    return null;
  }
  return (
    <Panel
      tone="muted"
      flush
      className="flex flex-col gap-2 border border-hairline-soft p-2.5"
    >
      <span className="text-2xs font-medium text-muted-foreground">
        {targetBudgets.length > 1
          ? "Both budgets after logging"
          : "Budget after logging"}
      </span>
      <div
        className={cn(
          "grid gap-2",
          targetBudgets.length > 1 ? "sm:grid-cols-2" : "grid-cols-1",
        )}
      >
        {targetBudgets.map((budget, index) => {
          const scale = index === 0 ? 1 : partnerScale;
          const delta = memberDeltas?.get(budget.eater.id) ?? baseDelta;
          if (!delta) return null;
          const impact = computeBudgetImpact(budget, delta, scale);
          return (
            <div
              key={budget.eater.id}
              className="flex items-baseline justify-between gap-2 rounded-well bg-sheet px-2.5 py-1.5 text-xs"
            >
              <span className="font-medium text-foreground-strong">
                {budget.eater.name}
                {scale !== 1 ? (
                  <span className="ml-1 font-mono text-2xs text-muted-foreground">
                    ({scale}×)
                  </span>
                ) : null}
              </span>
              <span className="font-mono text-2xs tabular-nums">
                <BudgetImpactValue value={impact.kcal} nutrient="kcal" />
                <span className="block text-muted-foreground">
                  Protein{" "}
                  <BudgetImpactValue
                    value={impact.protein}
                    nutrient="protein"
                  />
                </span>
              </span>
            </div>
          );
        })}
      </div>
    </Panel>
  );
}

// ── 1. Recent, Frequent & Catalog Search ─────────────────────────────────────

function CatalogFoodAmounts({
  food,
  eaters,
  mealType,
  isSubmitting,
  submitLabel,
  onSubmit,
  targetBudgets,
  repeatAmount,
}: {
  food:
    | { kind: "product"; id: ProductShortcode }
    | { kind: "ingredient"; id: IngredientShortcode };
  eaters: readonly { id: LedgerPartyShortcode; name: string }[];
  mealType?: MealType;
  isSubmitting: boolean;
  submitLabel: string;
  targetBudgets?: readonly DiaryPersonBudget[];
  repeatAmount?: MealFoodAmount | null;
  onSubmit: (
    amounts: ReadonlyMap<LedgerPartyShortcode, MealFoodAmount>,
  ) => void;
}) {
  const usualInput =
    eaters.length > 0
      ? {
          subjects: [
            food.kind === "product"
              ? ({ kind: "product", productId: food.id } as const)
              : ({ kind: "ingredient", ingredientId: food.id } as const),
          ],
          ledgerPartyIds: eaters.map(({ id }) => id),
          mealType,
        }
      : null;
  const usualAmounts = useQuery({
    queryKey: usualInput
      ? diary.usualAmounts.queryKey(usualInput)
      : (["operation", diary.usualAmounts.id, "empty"] as const),
    queryFn: usualInput
      ? ({ signal }) => diary.usualAmounts.call(usualInput, { signal })
      : skipToken,
  });
  const [edited, setEdited] = useState<
    Record<string, MealFoodAmount | null | undefined>
  >({});

  const productQuery = useQuery(
    entityDetailFor("product").queryOptions(
      food.kind === "product" ? food.id : "",
      { enabled: food.kind === "product" },
    ),
  );
  const product = productQuery.data;
  const ingredientQuery = useQuery(
    entityDetailFor("ingredient").queryOptions(
      food.kind === "ingredient" ? food.id : "",
      { enabled: food.kind === "ingredient" },
    ),
  );
  const ingredient = ingredientQuery.data;
  const detailQuery = food.kind === "product" ? productQuery : ingredientQuery;
  const toMappedProduct = (
    record:
      | NonNullable<typeof product>
      | NonNullable<typeof ingredient>["product"][number],
  ) => ({
    ...record,
    food: fieldValueOf(record.fields.food) ?? null,
    price: fieldValueOf(record.fields.price) ?? null,
  });
  const source = product
    ? { kind: "product" as const, product: toMappedProduct(product) }
    : ingredient
      ? {
          kind: "ingredient" as const,
          ingredient: {
            ...ingredient,
            product: ingredient.product.map(toMappedProduct),
          },
        }
      : null;
  const selectedProduct = source?.kind === "product" ? source.product : null;
  const mappings = selectedProduct
    ? getAllUnitMappingsFromProduct(selectedProduct)
    : source?.kind === "ingredient"
      ? getIngredientMappings(source.ingredient)
      : [];
  const suggestedUnits = foodAmountUnits(mappings);
  const resolvedAmounts = new Map<
    LedgerPartyShortcode,
    MealFoodAmount | null
  >();
  for (const { id } of eaters) {
    if (Object.hasOwn(edited, id)) {
      resolvedAmounts.set(id, edited[id] ?? null);
    } else {
      const history = usualAmounts.data?.amounts.find(
        (row) => row.ledgerPartyId === id,
      );
      resolvedAmounts.set(
        id,
        food.kind === "product"
          ? productFoodDefault(
              history?.lastConfirmedAmount ?? repeatAmount ?? undefined,
              mappings,
              selectedProduct?.food,
            )
          : (history?.lastConfirmedAmount ??
              repeatAmount ?? { value: 100, unit: "g" }),
      );
    }
  }

  const display =
    product?.nutritionDisplay ??
    (ingredient?.product.length === 1
      ? ingredient.nutritionProduct?.display
      : undefined);
  const brand = product ? fieldValueOf(product.fields.brandName) : null;
  const energy = display?.rows.find((row) => row.key === "kcal");
  const cue = [
    brand,
    display?.usda?.description,
    energy && `${formatCount(energy.amount, 1)} kcal · ${display?.basis}`,
  ]
    .filter(Boolean)
    .join(" · ");
  const nutritionFix =
    food.kind === "product"
      ? ({ kind: "product", productId: food.id } as const)
      : ingredient?.product.length === 1 && ingredient.nutritionProduct
        ? ({
            kind: "product",
            productId: ingredient.nutritionProduct.productId,
          } as const)
        : ({ kind: "ingredient", ingredientId: food.id } as const);
  const allValid =
    eaters.length > 0 && eaters.every(({ id }) => resolvedAmounts.get(id));

  if (detailQuery.isError) {
    return (
      <InlineLoadFailure
        title="Could not load food details"
        error={detailQuery.error}
        onRetry={() => void detailQuery.refetch()}
      />
    );
  }
  if (usualAmounts.isLoading || detailQuery.isLoading) {
    return <LoadingLine label="Loading portions…" />;
  }
  const portions = eaters.map(({ id, name }) => {
    const amount = resolvedAmounts.get(id) ?? null;
    const estimate = source ? calculateFoodAmount(amount, source) : null;
    return { id, name, amount, estimate };
  });
  const memberDeltas = new Map(
    portions.flatMap(({ id, estimate }) =>
      estimate ? [[id, deltaFromTotals(estimate.totals)] as const] : [],
    ),
  );

  return (
    <Stack gap="sm">
      {cue && <Description size="xs">{cue}</Description>}
      {portions.map(({ id, name, amount, estimate }) => {
        return (
          <Stack key={id} gap="xs">
            {eaters.length > 1 && (
              <span className="text-xs font-medium text-foreground-strong">
                {name}’s portion
              </span>
            )}
            <FoodAmountEditor
              amount={amount}
              onChange={(next) =>
                setEdited((prev) => ({ ...prev, [id]: next }))
              }
              sourceKind={food.kind}
              food={selectedProduct?.food}
              suggestedUnits={suggestedUnits}
              mappings={mappings}
              estimate={estimate}
              calories={estimate?.totals.nutrition.kcal}
              nutritionProvenance={nutritionDisplaySource(display)}
              nutritionUnavailable={
                !!source &&
                (!estimate || !hasKnownEstimate(estimate.totals.nutrition.kcal))
              }
              nutritionFix={nutritionFix}
            />
          </Stack>
        );
      })}
      {targetBudgets && (
        <LiveBudgetImpactStrip
          targetBudgets={targetBudgets}
          memberDeltas={memberDeltas}
        />
      )}
      <Row justify="end">
        <Button
          type="button"
          disabled={isSubmitting || !allValid}
          onClick={() => {
            const out = new Map<LedgerPartyShortcode, MealFoodAmount>();
            for (const { id } of eaters) {
              const value = resolvedAmounts.get(id);
              if (!value) return;
              out.set(id, value);
            }
            onSubmit(out);
          }}
        >
          <AddIcon className="size-3.5" />
          {eaters.length > 1 ? `${submitLabel} for both` : submitLabel}
        </Button>
      </Row>
    </Stack>
  );
}

type ManualFoodSource = Extract<
  DiaryRecentFood["source"],
  { sourceKind: "manual" }
>;

function RecentAndSearchPanel({
  recentFoods,
  isLoading,
  loadError,
  onRetry,
  eaters,
  mealType,
  isSubmitting,
  suggestions,
  suggestedRecipes,
  foodCues,
  onRepeatManual,
  onPickProduct,
  onPickIngredient,
  onPickRecipe,
  onPickUsda,
}: {
  recentFoods:
    | { recent: DiaryRecentFood[]; frequent: DiaryRecentFood[] }
    | undefined;
  isLoading: boolean;
  loadError: Error | null;
  onRetry: () => void;
  eaters: readonly { id: LedgerPartyShortcode; name: string }[];
  mealType?: MealType;
  isSubmitting: boolean;
  suggestions: React.ReactNode;
  suggestedRecipes: ReadonlyMap<RecipeShortcode, DiaryRecipeSuggestion>;
  foodCues: ReadonlyMap<string, string>;
  onRepeatManual: (
    item: DiaryRecentFood,
    source: ManualFoodSource,
    amounts: ReadonlyMap<LedgerPartyShortcode, MealFoodAmount | null>,
  ) => Promise<boolean>;
  onPickProduct: (
    productId: ProductShortcode,
    name: string,
    amounts: ReadonlyMap<LedgerPartyShortcode, MealFoodAmount>,
    repeat?: DiaryRecentFood,
  ) => Promise<boolean>;
  onPickIngredient: (
    ingredientId: Parameters<typeof saveMealFoodInput.parse>[0] extends never
      ? never
      : Extract<
          SaveMealFoodInput,
          { sourceKind: "ingredient" }
        >["ingredientId"],
    name: string,
    amounts: ReadonlyMap<LedgerPartyShortcode, MealFoodAmount>,
    repeat?: DiaryRecentFood,
  ) => Promise<boolean>;
  onPickUsda: (food: UsdaLogFood, name: string) => Promise<boolean>;
  onPickRecipe: (recipeId: RecipeShortcode, name: string) => void;
}) {
  const [repeatKey, setRepeatKey] = useState<string | null>(null);
  const [filterText, setFilterText] = useState("");
  const [listMode, setListMode] = useState<"frequent" | "recent">("frequent");
  const [catalogKind, setCatalogKind] = useState<
    "product" | "ingredient" | "recipe" | "usda"
  >("product");
  const [selectedProduct, setSelectedProduct] = useState<{
    id: ProductShortcode;
    name: string;
  } | null>(null);
  const [selectedIngredient, setSelectedIngredient] = useState<{
    id: Extract<
      SaveMealFoodInput,
      { sourceKind: "ingredient" }
    >["ingredientId"];
    name: string;
  } | null>(null);

  const items = useMemo(
    () =>
      (recentFoods?.[listMode] ?? []).filter(
        ({ source }) =>
          source.sourceKind !== "recipe" ||
          !suggestedRecipes.has(source.recipeId),
      ),
    [listMode, recentFoods, suggestedRecipes],
  );
  const filtered = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return items.slice(0, 12);
    return items
      .filter((item) => item.name.toLowerCase().includes(q))
      .slice(0, 16);
  }, [items, filterText]);

  return (
    <Stack gap="md">
      <div>
        <Stack gap="sm">
          <Row align="center" justify="between" gap="xs" wrap>
            <span className="text-xs font-semibold text-foreground-strong">
              Find food
            </span>
            <Row gap="xs">
              {(["product", "ingredient", "recipe", "usda"] as const).map(
                (kind) => (
                  <Button
                    key={kind}
                    type="button"
                    size="xs"
                    variant={catalogKind === kind ? "default" : "ghost"}
                    onClick={() => {
                      setCatalogKind(kind);
                      setSelectedProduct(null);
                      setSelectedIngredient(null);
                    }}
                  >
                    {kind === "product"
                      ? "Product"
                      : kind === "ingredient"
                        ? "Ingredient"
                        : kind === "recipe"
                          ? "Recipe"
                          : "USDA"}
                  </Button>
                ),
              )}
            </Row>
          </Row>

          {catalogKind === "product" ? (
            <>
              <EntityReferencePicker
                entity="product"
                creatable
                value={selectedProduct}
                setValue={setSelectedProduct}
                label="Product"
                placeholder="Search products & USDA-linked foods…"
              />
              {selectedProduct ? (
                <CatalogFoodAmounts
                  key={`product:${selectedProduct.id}`}
                  food={{ kind: "product", id: selectedProduct.id }}
                  eaters={eaters}
                  mealType={mealType}
                  isSubmitting={isSubmitting}
                  submitLabel="Log product"
                  onSubmit={(amounts) => {
                    void onPickProduct(
                      selectedProduct.id,
                      selectedProduct.name,
                      amounts,
                    ).then((saved) => {
                      if (saved) setSelectedProduct(null);
                    });
                  }}
                />
              ) : null}
            </>
          ) : catalogKind === "ingredient" ? (
            <>
              <EntityReferencePicker
                entity="ingredient"
                creatable
                value={selectedIngredient}
                setValue={setSelectedIngredient}
                mapItems={(items) =>
                  items.map((item) => ({
                    ...item,
                    secondary: [item.secondary, foodCues.get(item.id)]
                      .filter(Boolean)
                      .join(" · "),
                  }))
                }
                label="Ingredient"
                placeholder="Search household ingredients…"
              />
              {selectedIngredient ? (
                <CatalogFoodAmounts
                  key={`ingredient:${selectedIngredient.id}`}
                  food={{ kind: "ingredient", id: selectedIngredient.id }}
                  eaters={eaters}
                  mealType={mealType}
                  isSubmitting={isSubmitting}
                  submitLabel="Log ingredient"
                  onSubmit={(amounts) => {
                    void onPickIngredient(
                      selectedIngredient.id,
                      selectedIngredient.name,
                      amounts,
                    ).then((saved) => {
                      if (saved) setSelectedIngredient(null);
                    });
                  }}
                />
              ) : null}
            </>
          ) : catalogKind === "usda" ? (
            <UsdaQuickLog isSubmitting={isSubmitting} onLog={onPickUsda} />
          ) : (
            <EntityReferencePicker
              entity="recipe"
              value={null}
              setValue={(item) => {
                if (item) onPickRecipe(item.id, item.name);
              }}
              mapItems={(items) =>
                items.map((item) => {
                  const suggestion = suggestedRecipes.get(item.id);
                  if (!suggestion) return item;
                  const {
                    recentPreparation,
                    recentPreparations,
                    kcalPerServing,
                  } = suggestion;
                  const cooks = recipePreparationChoices(
                    recentPreparations,
                    recentPreparation,
                  );
                  return {
                    ...item,
                    secondary: [
                      cooks.length > 1
                        ? `Leftovers · ${countLabel(cooks.length, "open batch")}`
                        : cooks[0] &&
                          `Leftovers · ${recentPreparationText(cooks[0])}`,
                      kcalPerServing != null &&
                        `${amountRange(kcalPerServing, suggestion.kcalPerServingUpper ?? kcalPerServing, 0).text} kcal per serving`,
                      item.secondary,
                    ]
                      .filter(Boolean)
                      .join(" · "),
                  };
                })
              }
              label="Recipe"
              placeholder="Find a recipe…"
            />
          )}
        </Stack>
      </div>

      {suggestions}
      <DiaryRecipeSuggestions
        suggestions={[...suggestedRecipes.values()]}
        isSubmitting={isSubmitting}
        onPickRecipe={(recipe) => onPickRecipe(recipe.recipeId, recipe.name)}
      />

      {/* Frequent / Recent 1-tap list */}
      <Stack gap="sm">
        <Row align="center" justify="between" gap="sm" wrap>
          <Row align="center" gap="xs">
            <HistoryIcon className="size-3.5 text-muted-foreground" />
            <span className="text-xs font-semibold text-foreground-strong">
              From the last 21 days
            </span>
          </Row>
          <Row gap="xs">
            <Button
              type="button"
              size="xs"
              variant={listMode === "frequent" ? "default" : "outline"}
              onClick={() => setListMode("frequent")}
            >
              Frequent
            </Button>
            <Button
              type="button"
              size="xs"
              variant={listMode === "recent" ? "default" : "outline"}
              onClick={() => setListMode("recent")}
            >
              Recent
            </Button>
          </Row>
        </Row>

        <div className="relative">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={filterText}
            onChange={(event) => setFilterText(event.target.value)}
            placeholder="Filter recent and frequent foods…"
            aria-label="Filter recent and frequent foods"
            className="pl-8"
          />
        </div>

        {loadError ? (
          <InlineLoadFailure
            title="Could not load recent foods"
            error={loadError}
            onRetry={onRetry}
          />
        ) : isLoading ? (
          <LoadingLine label="Loading recent foods…" />
        ) : filtered.length === 0 ? (
          <Panel tone="muted" flush className="p-3">
            <Description size="xs">
              {items.length === 0
                ? "No foods logged in the last 21 days yet. Use Search above, Quick macros, or Barcode."
                : "No recent foods match that filter."}
            </Description>
          </Panel>
        ) : (
          <ul className="m-0 flex list-none flex-col divide-y divide-border rounded-sheet border border-border bg-sheet p-0">
            {filtered.map((item) => {
              const { source } = item;
              return (
                <li key={item.key} className="px-3 py-2">
                  <Row align="center" justify="between" gap="sm">
                    <div className="min-w-0 flex-1">
                      <Row align="center" gap="xs" wrap>
                        <span className="truncate text-sm font-medium text-foreground-strong">
                          {item.name}
                        </span>
                        <Badge variant="secondary" size="xs">
                          {source.sourceKind === "manual"
                            ? source.fdcId == null
                              ? "Quick Add"
                              : "USDA"
                            : source.sourceKind === "recipe"
                              ? "Recipe"
                              : source.sourceKind === "product"
                                ? "Product"
                                : "Ingredient"}
                        </Badge>
                        {item.timesLogged > 1 ? (
                          <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                            {item.timesLogged}×
                          </span>
                        ) : null}
                      </Row>
                      <div className="mt-0.5 flex flex-wrap gap-x-2 text-2xs text-muted-foreground">
                        {item.amount ? (
                          <span className="font-mono tabular-nums">
                            {formatFoodAmount(item.amount)}
                          </span>
                        ) : null}
                        {source.sourceKind === "manual" &&
                        source.nutrients.kcal != null ? (
                          <span className="font-mono tabular-nums">
                            {formatCount(Math.round(source.nutrients.kcal), 0)}{" "}
                            kcal
                            {source.nutrients.protein != null
                              ? ` · P ${formatCount(Math.round(source.nutrients.protein), 0)}g`
                              : ""}
                          </span>
                        ) : null}
                        <span>
                          Last{" "}
                          {formatCalendarDay(item.lastLoggedOn, "monthDay")}
                        </span>
                      </div>
                    </div>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={isSubmitting}
                      aria-expanded={
                        source.sourceKind === "recipe"
                          ? undefined
                          : repeatKey === item.key
                      }
                      onClick={() => {
                        if (source.sourceKind === "recipe")
                          onPickRecipe(source.recipeId, item.name);
                        else
                          setRepeatKey((current) =>
                            current === item.key ? null : item.key,
                          );
                      }}
                    >
                      <AddIcon className="size-3" />
                      {source.sourceKind === "recipe" ? "Portion" : "Repeat"}
                    </Button>
                  </Row>
                  {repeatKey === item.key && source.sourceKind !== "recipe" && (
                    <div className="mt-2">
                      {source.sourceKind === "manual" ? (
                        <ManualRepeatAmounts
                          item={item}
                          eaters={eaters}
                          isSubmitting={isSubmitting}
                          onSubmit={async (amounts) => {
                            if (await onRepeatManual(item, source, amounts))
                              setRepeatKey(null);
                          }}
                        />
                      ) : (
                        <CatalogFoodAmounts
                          food={
                            source.sourceKind === "product"
                              ? { kind: "product", id: source.productId }
                              : { kind: "ingredient", id: source.ingredientId }
                          }
                          eaters={eaters}
                          mealType={mealType}
                          repeatAmount={item.amount}
                          isSubmitting={isSubmitting}
                          submitLabel="Log repeat"
                          onSubmit={async (amounts) => {
                            const saved =
                              source.sourceKind === "product"
                                ? await onPickProduct(
                                    source.productId,
                                    item.name,
                                    amounts,
                                    item,
                                  )
                                : await onPickIngredient(
                                    source.ingredientId,
                                    item.name,
                                    amounts,
                                    item,
                                  );
                            if (saved) setRepeatKey(null);
                          }}
                        />
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Stack>
    </Stack>
  );
}

function ManualRepeatAmounts({
  item,
  eaters,
  isSubmitting,
  onSubmit,
}: {
  item: DiaryRecentFood;
  eaters: readonly { id: LedgerPartyShortcode; name: string }[];
  isSubmitting: boolean;
  onSubmit: (
    amounts: ReadonlyMap<LedgerPartyShortcode, MealFoodAmount | null>,
  ) => void;
}) {
  const [edited, setEdited] = useState<
    Partial<Record<LedgerPartyShortcode, MealFoodAmount | null>>
  >({});
  const amounts = new Map(
    eaters.map(({ id }) => [
      id,
      Object.hasOwn(edited, id) ? (edited[id] ?? null) : item.amount,
    ]),
  );
  return (
    <Stack gap="sm">
      {item.amount &&
        eaters.map(({ id, name }) => {
          const amount = amounts.get(id);
          return (
            <label key={id} className="flex items-center gap-2 text-sm">
              {eaters.length > 1 ? name : "Amount"}
              <NumberInput
                className="w-32"
                step="any"
                min={0}
                endAdornment={item.amount?.unit}
                value={amount?.value ?? null}
                onValueChange={(value) => {
                  const unit = item.amount?.unit;
                  setEdited((current) => ({
                    ...current,
                    [id]:
                      unit && value != null && value > 0
                        ? { value, unit }
                        : null,
                  }));
                }}
              />
            </label>
          );
        })}
      <Button
        type="button"
        className="self-end"
        disabled={
          isSubmitting ||
          eaters.length === 0 ||
          (!!item.amount && [...amounts.values()].some((amount) => !amount))
        }
        onClick={() => onSubmit(amounts)}
      >
        Log repeat
      </Button>
    </Stack>
  );
}

// ── 2. Quick Calories & Macros ───────────────────────────────────────────────

const DRAFT_MACROS = [
  { key: "kcal", label: "kcal" },
  { key: "protein", label: "Protein (g)" },
  { key: "carbs", label: "Carbs (g)" },
  { key: "fat", label: "Fat (g)" },
] as const;
const QUICK_MACROS = [
  { ...DRAFT_MACROS[0], label: "Calories (kcal)", placeholder: "e.g. 520" },
  ...DRAFT_MACROS.slice(1),
  { key: "fiber", label: "Fiber (g)", placeholder: "Optional" },
] as const;

const blankDraft = (
  id: string,
  amount: ParsedFoodDraft["amount"] = null,
): ParsedFoodDraft => ({
  id,
  name: "",
  amount,
  kcal: "",
  protein: "",
  carbs: "",
  fat: "",
  fiber: "",
  isEstimate: true,
  hasParsedMacros: false,
});

type DraftEditorProps = {
  draft: ParsedFoodDraft;
  onChange: (patch: Partial<ParsedFoodDraft>) => void;
};

/** One number field per macro; `led` puts its glyph first, so a quick entry scans by shape. */
function MacroFields({
  draft,
  onChange,
  fields,
  led = false,
}: DraftEditorProps & {
  fields: readonly {
    key: (typeof QUICK_MACROS)[number]["key"];
    label: string;
    placeholder?: string;
  }[];
  led?: boolean;
}) {
  return fields.map(({ key, label, placeholder = led ? "0" : "—" }) => {
    const MacroIcon = MEAL_MEASURE_ICONS[key];
    const wide = led && key === "kcal";
    return (
      <div
        key={key}
        className={cn(
          wide && "col-span-2",
          "grid",
          led ? "gap-1.5" : "gap-1",
          wide && "sm:col-span-3",
        )}
      >
        <Label
          htmlFor={`${draft.id}-${key}`}
          className={led ? "gap-1.5" : "text-2xs text-muted-foreground"}
        >
          {led ? (
            <MacroIcon
              className="size-3.5 shrink-0 text-muted-foreground"
              aria-hidden
            />
          ) : null}
          {label}
        </Label>
        <NumberInput
          id={`${draft.id}-${key}`}
          size={led ? undefined : "sm"}
          min={0}
          step="any"
          placeholder={placeholder}
          inputClassName={wide ? "text-base" : undefined}
          value={draftNumber(draft[key])}
          onValueChange={(next) => onChange({ [key]: numberDraft(next) })}
        />
      </div>
    );
  });
}

function EstimateCheck({
  draft,
  onChange,
  className,
  children,
}: DraftEditorProps & { className: string; children: React.ReactNode }) {
  return (
    <label
      htmlFor={`${draft.id}-est`}
      className={cn("flex cursor-pointer items-center gap-2", className)}
    >
      <Checkbox
        id={`${draft.id}-est`}
        checked={draft.isEstimate}
        onCheckedChange={(isEstimate) => onChange({ isEstimate })}
      />
      <span>{children}</span>
    </label>
  );
}

function QuickMacrosPanel({
  defaultLabel,
  targetBudgets,
  partnerScale,
  isSubmitting,
  onSave,
}: {
  defaultLabel: string;
  targetBudgets: readonly DiaryPersonBudget[];
  partnerScale: number;
  isSubmitting: boolean;
  onSave: (draft: {
    name: string;
    nutrients: MealFoodNutrients;
    isEstimate: boolean;
  }) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState(() => blankDraft(id));
  const update = (patch: Partial<ParsedFoodDraft>) =>
    setDraft((current) => ({ ...current, ...patch }));
  const nutrients = buildNutrientsFromDraft(draft);
  const { kcal = null, protein = null } = nutrients;
  const implied = impliedMacroKcal(nutrients);
  const hasAnyValue = Object.keys(nutrients).length > 0;

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!hasAnyValue) return;
    onSave({
      name: draft.name.trim() || defaultLabel,
      nutrients,
      isEstimate: draft.isEstimate,
    });
  };

  return (
    <form onSubmit={handleSubmit}>
      <Stack gap="md">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <MacroFields
            led
            draft={draft}
            onChange={update}
            fields={QUICK_MACROS}
          />
          <div className="col-span-2 grid gap-1.5">
            <Label htmlFor={`${id}-label`}>Note / food name</Label>
            <Input
              id={`${id}-label`}
              placeholder={defaultLabel}
              value={draft.name}
              onChange={(event) => update({ name: event.target.value })}
            />
          </div>
        </div>

        {implied != null ? (
          <Row align="center" justify="between" gap="sm" wrap>
            <Description size="xs">
              Macros imply ~{formatCount(implied, 0)} kcal (4P + 4C + 9F).
            </Description>
            {kcal == null ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => update({ kcal: String(implied) })}
              >
                Use {formatCount(implied, 0)} kcal
              </Button>
            ) : null}
          </Row>
        ) : null}

        <EstimateCheck draft={draft} onChange={update} className="text-xs">
          Mark as rough estimate (~)
        </EstimateCheck>

        <LiveBudgetImpactStrip
          targetBudgets={targetBudgets}
          partnerScale={partnerScale}
          baseDelta={pointDelta(kcal, protein, draft.isEstimate)}
        />

        <Row justify="end">
          <Button type="submit" disabled={!hasAnyValue || isSubmitting}>
            <CaloriesIcon className="size-3.5" />
            {isSubmitting ? "Logging…" : "Log quick macros"}
          </Button>
        </Row>
      </Stack>
    </form>
  );
}

// ── 3. Barcode-to-log ────────────────────────────────────────────────────────

function BarcodeLogPanel({
  targetBudgets,
  mealType,
  isSubmitting,
  onLogProduct,
}: {
  targetBudgets: readonly DiaryPersonBudget[];
  mealType?: MealType;
  isSubmitting: boolean;
  onLogProduct: (
    productId: ProductShortcode,
    name: string,
    amounts: ReadonlyMap<LedgerPartyShortcode, MealFoodAmount>,
  ) => void;
}) {
  const [codeInput, setCodeInput] = useState("");
  const [lookupResult, setLookupResult] = useState<ProductLookupUpcOut | null>(
    null,
  );
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [isLookingUp, setIsLookingUp] = useState(false);
  const [resolvedProductId, setResolvedProductId] =
    useState<ProductShortcode | null>(null);
  const [resolvedProductName, setResolvedProductName] = useState<string | null>(
    null,
  );
  const [scanning, setScanning] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanFrameRef = useRef<number | null>(null);

  const cameraRequest = useRef(0);
  const lookupRequest = useRef(0);
  const stopCamera = useCallback(() => {
    cameraRequest.current++;
    if (scanFrameRef.current != null) {
      cancelAnimationFrame(scanFrameRef.current);
      scanFrameRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
    setScanning(false);
  }, []);

  useEffect(
    () => () => {
      lookupRequest.current++;
      stopCamera();
    },
    [stopCamera],
  );

  const clearLookup = () => {
    setLookupError(null);
    setLookupResult(null);
    setResolvedProductId(null);
    setResolvedProductName(null);
  };

  const runLookup = async (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const request = ++lookupRequest.current;
    stopCamera();
    clearLookup();
    setIsLookingUp(true);
    try {
      const normalized = barcodeForLookup(trimmed);
      const result = await productOps.lookupUpc.call({ upc: normalized });
      if (request !== lookupRequest.current) return;
      setLookupResult(result);
      if (result.localProduct) {
        setResolvedProductId(
          parseShortcodeFor("product", result.localProduct.id),
        );
        setResolvedProductName(result.localProduct.name);
      }
    } catch (error) {
      if (request === lookupRequest.current) {
        setLookupError(
          getErrorMessage(error) || "Enter a valid 8–14 digit UPC/EAN barcode.",
        );
      }
    } finally {
      if (request === lookupRequest.current) setIsLookingUp(false);
    }
  };

  const createByUpc = useMutation(
    productOps.findOrCreateByUPC.mutationOptions(),
  );

  const createLookupProduct = async (upc: string) => {
    const request = ++lookupRequest.current;
    try {
      const created = await createByUpc.mutateAsync({ upc });
      if (request !== lookupRequest.current) return;
      setResolvedProductId(parseShortcodeFor("product", created.product.id));
      setResolvedProductName(created.product.name);
      toast.success(
        created.created
          ? `Added ${created.product.name} to Cubby products`
          : `Matched ${created.product.name}`,
      );
    } catch (error) {
      if (request === lookupRequest.current) showErrorToast(error);
    }
  };

  const startCamera = async () => {
    stopCamera();
    const request = cameraRequest.current;
    setCameraError(null);
    const Detector = getBarcodeDetectorCtor();
    if (!Detector || !navigator.mediaDevices?.getUserMedia) {
      setCameraError(
        "Live camera barcode scanning is not supported in this browser. Type or paste the barcode digits below.",
      );
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } },
      });
      if (request !== cameraRequest.current) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      streamRef.current = stream;
      setScanning(true);
      const detector = new Detector({
        formats: ["upc_a", "upc_e", "ean_13", "ean_8", "code_128"],
      });
      const tick = async () => {
        if (request !== cameraRequest.current) return;
        const video = videoRef.current;
        if (video && video.srcObject !== stream) {
          video.srcObject = stream;
          void video.play().catch((error: unknown) => {
            if (request !== cameraRequest.current) return;
            stopCamera();
            setCameraError(
              `Unable to play camera video. Type or paste the barcode instead. ${getErrorMessage(error)}`,
            );
          });
        }
        if (video && video.readyState >= 2) {
          try {
            const hits = await detector.detect(video);
            if (request !== cameraRequest.current) return;
            const code = hits[0]?.rawValue?.trim();
            if (code) {
              setCodeInput(code);
              void runLookup(code);
              return;
            }
          } catch {
            // SILENT: frame decode errors are expected while focusing.
          }
        }
        if (request === cameraRequest.current) {
          scanFrameRef.current = requestAnimationFrame(() => void tick());
        }
      };
      scanFrameRef.current = requestAnimationFrame(() => void tick());
    } catch (error) {
      if (request !== cameraRequest.current) return;
      stopCamera();
      setCameraError(getErrorMessage(error) || "Camera permission was denied.");
    }
  };

  return (
    <Stack gap="md">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void runLookup(codeInput);
        }}
      >
        <Stack gap="xs">
          <Label htmlFor="diary-barcode-input">UPC / EAN barcode</Label>
          <Row gap="xs" align="center">
            <Input
              id="diary-barcode-input"
              inputMode="numeric"
              className="flex-1 font-mono tabular-nums"
              placeholder="e.g. 0016000275263"
              value={codeInput}
              onChange={(event) => {
                lookupRequest.current++;
                clearLookup();
                stopCamera();
                setIsLookingUp(false);
                setCodeInput(event.target.value);
              }}
            />
            <Button type="submit" disabled={!codeInput.trim() || isLookingUp}>
              <LabelsIcon className="size-3.5" />
              {isLookingUp ? "Checking…" : "Look up"}
            </Button>
            {scanning ? (
              <Button type="button" variant="outline" onClick={stopCamera}>
                Stop camera
              </Button>
            ) : (
              <Button
                type="button"
                variant="outline"
                onClick={() => void startCamera()}
              >
                <CameraIcon className="size-3.5" />
                Scan
              </Button>
            )}
          </Row>
          <Description size="xs">
            Checks your Cubby products, USDA branded foods, and UPC lookup
            before creating anything. Never changes pantry inventory.
          </Description>
        </Stack>
      </form>

      {cameraError ? (
        <p role="alert" className="text-xs text-warning-ink">
          {cameraError}
        </p>
      ) : null}

      {scanning ? (
        <div className="overflow-hidden rounded-sheet border border-border bg-black">
          <video
            ref={videoRef}
            playsInline
            muted
            className="max-h-56 w-full object-cover"
          />
        </div>
      ) : null}

      {lookupError ? (
        <p role="alert" className="text-sm text-destructive">
          {lookupError}
        </p>
      ) : null}

      {lookupResult && !resolvedProductId ? (
        <Panel tone="default" className="p-3">
          <Stack gap="sm">
            {lookupResult.usdaFood || lookupResult.externalLookup ? (
              <>
                <div className="text-sm font-semibold text-foreground-strong">
                  {lookupResult.usdaFood?.name ??
                    lookupResult.externalLookup?.name}
                </div>
                <Row gap="xs" wrap>
                  {lookupResult.usdaFood ? (
                    <Badge variant="info" size="xs">
                      USDA match
                    </Badge>
                  ) : null}
                  {lookupResult.externalLookup ? (
                    <Badge variant="secondary" size="xs">
                      {lookupResult.externalLookup.source}
                    </Badge>
                  ) : null}
                  {(lookupResult.usdaFood?.brandName ??
                  lookupResult.externalLookup?.brandName) ? (
                    <span className="text-xs text-muted-foreground">
                      {lookupResult.usdaFood?.brandName ??
                        lookupResult.externalLookup?.brandName}
                    </span>
                  ) : null}
                </Row>
                <Description size="xs">
                  Not in your Cubby products yet. Create it to log with USDA /
                  label nutrition (no inventory entry is created).
                </Description>
                <Row justify="end">
                  <Button
                    type="button"
                    disabled={createByUpc.isPending}
                    onClick={() => void createLookupProduct(lookupResult.upc)}
                  >
                    {createByUpc.isPending
                      ? "Creating product…"
                      : "Create product & choose amount"}
                  </Button>
                </Row>
              </>
            ) : (
              <Description size="xs">
                No Cubby product, USDA record, or UPC match found for{" "}
                <span className="font-mono">{lookupResult.upc}</span>. Switch to
                Quick macros to log from the package label.
              </Description>
            )}
          </Stack>
        </Panel>
      ) : null}

      {resolvedProductId ? (
        <Panel tone="default" className="p-3">
          <Stack gap="md">
            <Row align="center" justify="between" gap="sm">
              <div className="min-w-0">
                <div className="truncate text-sm font-semibold text-foreground-strong">
                  {resolvedProductName ?? "Product"}
                </div>
              </div>
              <Badge variant="positive" size="xs">
                Matched
              </Badge>
            </Row>

            <CatalogFoodAmounts
              key={resolvedProductId}
              food={{ kind: "product", id: resolvedProductId }}
              eaters={targetBudgets.map(({ eater }) => eater)}
              mealType={mealType}
              targetBudgets={targetBudgets}
              isSubmitting={isSubmitting}
              submitLabel={isSubmitting ? "Logging…" : "Log scanned food"}
              onSubmit={(amounts) =>
                onLogProduct(
                  resolvedProductId,
                  resolvedProductName ?? "Product",
                  amounts,
                )
              }
            />
          </Stack>
        </Panel>
      ) : null}
    </Stack>
  );
}

// ── 4. Photo Estimate with Correction ────────────────────────────────────────

async function mealJpeg(file: File) {
  const image = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 1280 / Math.max(image.width, image.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Unable to open photo");
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.84);
  } finally {
    image.close();
  }
}

function EstimateButton({
  source,
  onEstimate,
}: {
  source: string | File;
  onEstimate: (drafts: ParsedFoodDraft[]) => void;
}) {
  const estimate = useMutation({
    mutationFn: async () =>
      ai.estimateMealFood.call(
        typeof source === "string"
          ? { description: source }
          : { jpegBase64: await mealJpeg(source) },
      ),
    gcTime: 0,
  });
  const run = () =>
    estimate.mutate(undefined, {
      onSuccess: (result) =>
        onEstimate([
          {
            id: crypto.randomUUID(),
            name: result.name,
            kcal: String(result.kcal),
            protein: String(result.protein),
            carbs: String(result.carbs),
            fat: String(result.fat),
            fiber: "",
            isEstimate: true,
            hasParsedMacros: true,
            amount: { value: 1, unit: "serving" },
          },
        ]),
    });
  return (
    <Stack gap="xs">
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={estimate.isPending}
        onClick={run}
      >
        <AiIcon className="size-3" />
        {estimate.isPending ? "Estimating…" : "Estimate macros"}
      </Button>
      <Description size="xs">
        Sends this {typeof source === "string" ? "text" : "photo"} to the AI
        provider and replaces the draft. Review portions before logging.
      </Description>
      {estimate.isError && (
        <Description role="alert">
          Couldn’t estimate this meal. Try again or enter macros below.
        </Description>
      )}
      {estimate.data && <output>{estimate.data.assumptions}</output>}
    </Stack>
  );
}

function PhotoEstimatePanel({
  targetBudgets,
  partnerScale,
  isSubmitting,
  onSaveItems,
}: {
  targetBudgets: readonly DiaryPersonBudget[];
  partnerScale: number;
  isSubmitting: boolean;
  onSaveItems: (items: readonly ParsedFoodDraft[]) => Promise<void>;
}) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [photo, setPhoto] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  const [portionScale, setPortionScale] = useState<number>(1);
  const [drafts, setDrafts] = useState<ParsedFoodDraft[]>([
    blankDraft("photo-0", { value: 1, unit: "serving" }),
  ]);

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  const handleFileChange = async (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPreviewUrl(URL.createObjectURL(file));
    setPhoto(file);
    setPortionScale(1);
    event.target.value = "";
  };

  const scaledDrafts = useMemo(
    () =>
      portionScale === 1
        ? drafts
        : drafts.map((draft) => ({
            ...draft,
            kcal: scaleNumericText(draft.kcal, portionScale),
            protein: scaleNumericText(draft.protein, portionScale),
            carbs: scaleNumericText(draft.carbs, portionScale),
            fat: scaleNumericText(draft.fat, portionScale),
            fiber: scaleNumericText(draft.fiber, portionScale),
          })),
    [drafts, portionScale],
  );

  const validDrafts = scaledDrafts.filter(isLoggableDraft);
  const totalDelta = sumDraftDelta(validDrafts);

  return (
    <Stack gap="md">
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="sr-only"
        aria-label="Capture or choose a meal photo"
        onChange={(event) => void handleFileChange(event)}
      />

      <Panel
        tone="muted"
        flush
        className="flex flex-col gap-3 border border-hairline-soft p-3"
      >
        <Row align="center" justify="between" gap="sm" wrap>
          <div className="min-w-0">
            <div className="text-sm font-medium text-foreground-strong">
              Meal photo
            </div>
            <Description size="xs">
              Choose a photo to estimate the meal. The photo stays on this
              device until you request an estimate.
            </Description>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isSubmitting}
            onClick={() => fileInputRef.current?.click()}
          >
            <AddPhotoIcon className="size-3.5" />
            {previewUrl ? "Replace photo" : "Take or choose photo"}
          </Button>
        </Row>

        {previewUrl ? (
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
            <img
              src={previewUrl}
              alt="Captured meal preview"
              className="h-32 w-full rounded-well border border-border object-cover sm:w-40"
            />
            <Stack gap="xs" className="min-w-0 flex-1">
              {photo && (
                <EstimateButton
                  key={previewUrl}
                  source={photo}
                  onEstimate={setDrafts}
                />
              )}
            </Stack>
          </div>
        ) : null}
      </Panel>

      <Row align="center" justify="between" gap="xs" wrap>
        <span className="text-xs font-medium text-foreground-secondary">
          Portion scale
        </span>
        <Row gap="xs">
          {[0.5, 0.75, 1, 1.25, 1.5].map((scale) => (
            <Button
              key={scale}
              type="button"
              size="xs"
              variant={portionScale === scale ? "default" : "outline"}
              onClick={() => setPortionScale(scale)}
            >
              {scale}×
            </Button>
          ))}
        </Row>
      </Row>

      <DraftEstimateEditorList
        drafts={drafts}
        onChange={setDrafts}
        emptyPlaceholder="e.g. Grilled salmon bowl"
      />

      <LiveBudgetImpactStrip
        targetBudgets={targetBudgets}
        partnerScale={partnerScale}
        baseDelta={totalDelta}
      />

      <Row justify="end">
        <Button
          type="button"
          disabled={validDrafts.length === 0 || isSubmitting}
          onClick={() => void onSaveItems(validDrafts)}
        >
          <AddIcon className="size-3.5" />
          {isSubmitting ? "Saving…" : "Save photo estimate"}
        </Button>
      </Row>
    </Stack>
  );
}

// ── 5. Voice / Natural-Text Estimate with Correction ─────────────────────────

function VoiceEstimatePanel({
  targetBudgets,
  partnerScale,
  isSubmitting,
  onSaveItems,
}: {
  targetBudgets: readonly DiaryPersonBudget[];
  partnerScale: number;
  isSubmitting: boolean;
  onSaveItems: (items: readonly ParsedFoodDraft[]) => Promise<void>;
}) {
  const [transcript, setTranscript] = useState("");
  const [listening, setListening] = useState(false);
  const [speechError, setSpeechError] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<ParsedFoodDraft[]>([]);
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const speechSupported = useMemo(() => getSpeechRecognitionCtor() != null, []);

  useEffect(() => {
    return () => {
      const recognition = recognitionRef.current;
      recognitionRef.current = null;
      recognition?.stop();
    };
  }, []);

  const parseTranscript = (text: string) => {
    setDrafts(parseVoiceOrTextFoodEstimate(text));
  };

  const toggleDictation = () => {
    if (listening) {
      const recognition = recognitionRef.current;
      recognitionRef.current = null;
      recognition?.stop();
      setListening(false);
      return;
    }
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      setSpeechError(
        "Browser voice dictation is unavailable here. Type or paste what you ate below.",
      );
      return;
    }
    setSpeechError(null);
    const recognition = new Ctor();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = "en-US";
    recognition.addEventListener("result", (rawEvent) => {
      if (recognitionRef.current !== recognition) return;
      const event = rawEvent as unknown as BrowserSpeechEvent;
      const parts: string[] = [];
      for (let i = 0; i < event.results.length; i += 1) {
        const piece = event.results[i]?.[0]?.transcript;
        if (piece) parts.push(piece);
      }
      const combined = parts.join(" ").trim();
      setTranscript(combined);
      setDrafts(parseVoiceOrTextFoodEstimate(combined));
    });
    recognition.addEventListener("error", (rawEvent) => {
      if (recognitionRef.current !== recognition) return;
      recognitionRef.current = null;
      const event = rawEvent as unknown as { error?: string };
      setSpeechError(
        event.error === "not-allowed"
          ? "Microphone permission was denied."
          : `Voice capture stopped (${event.error ?? "error"}).`,
      );
      setListening(false);
    });
    recognition.addEventListener("end", () => {
      if (recognitionRef.current !== recognition) return;
      recognitionRef.current = null;
      setListening(false);
    });
    recognitionRef.current = recognition;
    setListening(true);
    try {
      recognition.start();
    } catch (error) {
      recognitionRef.current = null;
      setListening(false);
      setSpeechError(getErrorMessage(error));
    }
  };

  const validDrafts = drafts.filter(isLoggableDraft);
  const totalDelta = sumDraftDelta(validDrafts);
  const validCount = validDrafts.length;

  return (
    <Stack gap="md">
      <Panel
        tone="muted"
        flush
        className="flex flex-col gap-2.5 border border-hairline-soft p-3"
      >
        <Row align="center" justify="between" gap="sm" wrap>
          <div className="min-w-0">
            <div className="text-sm font-medium text-foreground-strong">
              Speak or type what you ate
            </div>
            <Description size="xs">
              Include quantities or rough macros, e.g. “200g Greek yogurt 180
              kcal 18p and 1 banana 105 kcal 27c”. Review and correct every line
              before saving.
            </Description>
          </div>
          <Button
            type="button"
            variant={listening ? "destructive" : "outline"}
            size="sm"
            disabled={!speechSupported && !listening}
            onClick={toggleDictation}
          >
            <ActivityIcon className="size-3.5" />
            {listening
              ? "Stop listening"
              : speechSupported
                ? "Start dictation"
                : "Mic unavailable"}
          </Button>
        </Row>

        <Textarea
          rows={3}
          aria-label="Spoken or typed food note"
          placeholder="e.g. Chicken burrito bowl about 680 kcal 46p 62c 24f and sparkling water"
          value={transcript}
          onChange={(event) => {
            const next = event.target.value;
            setTranscript(next);
            parseTranscript(next);
          }}
        />

        {!listening && transcript.trim() && (
          <EstimateButton
            key={transcript}
            source={transcript.trim()}
            onEstimate={setDrafts}
          />
        )}
        {speechError ? (
          <p role="alert" className="text-xs text-warning-ink">
            {speechError}
          </p>
        ) : null}
      </Panel>

      {drafts.length > 0 ? (
        <>
          <Row align="center" justify="between" gap="xs">
            <span className="text-xs font-semibold text-foreground-strong">
              Parsed items ({drafts.length}) — correct before logging
            </span>
            {drafts.some((draft) => !hasDraftNutrients(draft)) ? (
              <Badge variant="warning" size="xs">
                Enter macros for lines without numbers
              </Badge>
            ) : null}
          </Row>

          <DraftEstimateEditorList
            drafts={drafts}
            onChange={setDrafts}
            emptyPlaceholder="Food item"
          />

          <LiveBudgetImpactStrip
            targetBudgets={targetBudgets}
            partnerScale={partnerScale}
            baseDelta={totalDelta}
          />

          <Row justify="end">
            <Button
              type="button"
              disabled={validCount === 0 || isSubmitting}
              onClick={() => void onSaveItems(validDrafts)}
            >
              <AddIcon className="size-3.5" />
              {isSubmitting
                ? "Logging…"
                : `Log ${countLabel(validCount, "item")}`}
            </Button>
          </Row>
        </>
      ) : (
        <Description size="xs">
          Speak or type a meal, then choose Estimate macros or enter the amounts
          yourself.
        </Description>
      )}
    </Stack>
  );
}

// ── Shared editable draft rows (used by Photo & Voice correction) ────────────

function scaleNumericText(text: string, scale: number): string {
  const n = Number(text.trim());
  if (text.trim() === "" || !Number.isFinite(n)) return text;
  return String(Math.round(n * scale * 10) / 10);
}

function sumDraftDelta(drafts: readonly ParsedFoodDraft[]): BudgetDelta | null {
  const deltas = drafts
    .filter((draft) => draft.name.trim() !== "")
    .map((draft) => {
      const { kcal = null, protein = null } = buildNutrientsFromDraft(draft);
      return pointDelta(kcal, protein, draft.isEstimate);
    });
  if (deltas.length === 0) return null;
  return {
    kcal: aggregateEstimates(deltas.map((delta) => delta.kcal)),
    protein: aggregateEstimates(deltas.map((delta) => delta.protein)),
    rough: deltas.some((delta) => delta.rough),
  };
}

function DraftEstimateEditorList({
  drafts,
  onChange,
  emptyPlaceholder,
}: {
  drafts: readonly ParsedFoodDraft[];
  onChange: (next: ParsedFoodDraft[]) => void;
  emptyPlaceholder: string;
}) {
  const updateRow = (index: number, patch: Partial<ParsedFoodDraft>) => {
    onChange(
      drafts.map((row, i) => (i === index ? { ...row, ...patch } : row)),
    );
  };

  return (
    <Stack gap="sm">
      {drafts.map((draft, index) => (
        <Panel key={draft.id} tone="default" className="p-3">
          <Stack gap="sm">
            <Row align="center" gap="xs">
              <Input
                aria-label={`Item ${index + 1} name`}
                placeholder={emptyPlaceholder}
                className="flex-1"
                value={draft.name}
                onChange={(event) =>
                  updateRow(index, { name: event.target.value })
                }
              />
              {draft.amount ? (
                <Badge variant="secondary" size="sm" className="font-mono">
                  {formatFoodAmount(draft.amount)}
                </Badge>
              ) : null}
              {drafts.length > 1 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Remove item ${index + 1}`}
                  onClick={() => onChange(drafts.filter((_, i) => i !== index))}
                >
                  <DeleteIcon className="size-3.5" />
                </Button>
              ) : null}
            </Row>

            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <MacroFields
                draft={draft}
                onChange={(patch) => updateRow(index, patch)}
                fields={DRAFT_MACROS}
              />
            </div>

            <EstimateCheck
              draft={draft}
              onChange={(patch) => updateRow(index, patch)}
              className="text-2xs text-muted-foreground"
            >
              Rough estimate (~)
            </EstimateCheck>
          </Stack>
        </Panel>
      ))}

      <Button
        type="button"
        variant="outline"
        size="xs"
        className="self-start"
        onClick={() => onChange([...drafts, blankDraft(crypto.randomUUID())])}
      >
        <AddIcon className="size-3" />
        Add another item
      </Button>
    </Stack>
  );
}

// ── 6. Leftovers & Open Batches ──────────────────────────────────────────────

function LeftoversQuickPanel({
  date,
  recentMeals,
  isLoading,
  loadError,
  onRetry,
  isSubmitting,
  onOpenBalancer,
}: {
  date: string;
  recentMeals: ListRowOf<"meal">[] | undefined;
  isLoading: boolean;
  loadError: Error | null;
  onRetry: () => void;
  isSubmitting: boolean;
  onOpenBalancer: (choice: {
    sourceMealId: MealShortcode;
    mealRecipeId: MealRecipeId;
  }) => void;
}) {
  const openBatches = useMemo(() => {
    const ordered = [...(recentMeals ?? [])]
      .filter((m) => m.date <= date)
      .sort((a, b) => b.date.localeCompare(a.date));
    return ordered.flatMap((m) =>
      m.recipes
        .filter((mr) => mr.closedAt == null)
        .map((mr) => {
          const containers = formatYieldContainersLabel(mr.yieldDetails);
          return {
            key: `${m.id}:${mr.id}`,
            sourceMealId: m.id,
            mealRecipeId: mr.id,
            recipeName: mr.recipe.name,
            cookedDate: m.date,
            sourceMealName: m.name,
            scale: mr.scale,
            containers,
            kcal: mealEstimateText(
              mr.scaledTotals.nutrition.kcal,
              "kcal",
              "kcal",
            ),
            protein: mealEstimateText(
              mr.scaledTotals.nutrition.protein,
              "macro",
              "g",
            ),
          };
        }),
    );
  }, [recentMeals, date]);

  const [visibleCount, setVisibleCount] = useState(6);
  const visibleBatches = openBatches.slice(0, visibleCount);
  const sourceMealIds = [
    ...new Set(visibleBatches.map((batch) => batch.sourceMealId)),
  ];
  const preparations = useQueries({
    queries: sourceMealIds.map((mealId) =>
      meal.getPreparations.queryOptions({ mealId }),
    ),
  });
  const preparationsByMeal = new Map(
    sourceMealIds.map((mealId, index) => [mealId, preparations[index]]),
  );
  if (loadError)
    return (
      <InlineLoadFailure
        title="Could not load open batches"
        error={loadError}
        onRetry={onRetry}
      />
    );
  if (isLoading) return <LoadingLine label="Finding open prepared batches…" />;

  if (openBatches.length === 0) {
    return (
      <Panel tone="muted" flush className="p-3">
        <Description size="xs">
          No open prepared recipes from the last 21 days. Cook or plan a recipe
          first to portion leftovers here.
        </Description>
      </Panel>
    );
  }

  return (
    <Stack gap="xs">
      <Description size="xs">
        Choose a batch from the last 21 days to divide leftovers among diners.
      </Description>
      <ul className="m-0 flex list-none flex-col divide-y divide-border rounded-sheet border border-border bg-sheet p-0">
        {visibleBatches.map((batch) => {
          const query = preparationsByMeal.get(batch.sourceMealId);
          const preparation = query?.data?.preparations.find(
            (entry) => entry.mealRecipeId === batch.mealRecipeId,
          );
          const summary = preparation?.sourceSummary;
          const physical = summary?.physicalRemainingGrams;
          const unassigned = summary?.unassignedGrams;
          return (
            <li
              key={batch.key}
              className="flex items-center justify-between gap-3 px-3 py-2.5"
            >
              <div className="min-w-0 flex-1">
                <Row align="center" gap="xs" wrap>
                  <CookIcon className="size-3.5 text-muted-foreground" />
                  <span className="truncate text-sm font-medium text-foreground-strong">
                    {batch.recipeName}
                  </span>
                  {batch.scale !== 1 ? (
                    <Badge variant="secondary" size="xs" className="font-mono">
                      {formatCount(batch.scale, 2)}×
                    </Badge>
                  ) : null}
                </Row>
                <div className="mt-0.5 flex flex-wrap gap-x-2 text-2xs text-muted-foreground">
                  <span>
                    {batch.sourceMealName ? `${batch.sourceMealName} · ` : ""}
                    {formatCalendarDay(batch.cookedDate, "monthDay")}
                  </span>
                  {physical != null ? (
                    <span className="font-medium tabular-nums">
                      {preparation?.yieldBasis.kind === "actual"
                        ? ""
                        : "About "}
                      {formatCount(Math.max(0, physical), 0)} g left
                    </span>
                  ) : query?.isPending ? (
                    <span>Checking remaining amount…</span>
                  ) : (
                    <span>Remaining amount unavailable</span>
                  )}
                  {unassigned != null && unassigned !== physical ? (
                    <span className="tabular-nums">
                      {unassigned < 0
                        ? `${formatCount(-unassigned, 0)} g over batch`
                        : `${formatCount(unassigned, 0)} g unassigned`}
                    </span>
                  ) : null}
                  {batch.containers ? <span>{batch.containers}</span> : null}
                  <span className="font-mono tabular-nums">
                    <SpokenMeasure {...batch.kcal} /> · Protein{" "}
                    <SpokenMeasure {...batch.protein} />
                  </span>
                </div>
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={isSubmitting}
                onClick={() =>
                  onOpenBalancer({
                    sourceMealId: batch.sourceMealId,
                    mealRecipeId: batch.mealRecipeId,
                  })
                }
              >
                Portion
              </Button>
            </li>
          );
        })}
      </ul>
      {visibleCount < openBatches.length ? (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="self-start"
          onClick={() => setVisibleCount((count) => count + 6)}
        >
          Show more batches
        </Button>
      ) : null}
    </Stack>
  );
}
