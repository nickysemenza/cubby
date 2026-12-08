import type {
  MealFoodAmount,
  MealPreparationYieldBasis,
} from "@cubby/schemas/meal";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { countLabel } from "@cubby/shared/pluralize";
import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { useEntityMetadata } from "~/entity/metadata";
import { buildRecordComboboxItem } from "~/entity/picker/combobox-builders";
import { Picker } from "~/entity/picker/picker";
import { formatDateSpan } from "~/lib/date-span";
import { calculateFoodAmount } from "~/lib/meal-food-nutrition";
import { draftNumber, NumberInput, numberDraft } from "~/ui/forms/number-input";
import { RemoveButton } from "~/ui/forms/remove-button";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Label } from "~/ui/primitives/label";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Overlay } from "~/ui/surfaces/overlay";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { FoodAmountEditor, formatFoodAmount } from "../food-amount-editor";
import { MealNutritionEstimates } from "../meal-nutrition";
import {
  formatLineDecisionLabel,
  removeLineDecision,
  summarizeRecipeDecisions,
} from "../recipe-decision-summary";
import {
  mealLabel,
  type MealPreparation,
  type PreparationEaterOption,
  type PreparationSaveRequest,
  type PreparationTargetOption,
} from "./types";

type PortionDraft = {
  id: string;
  targetMealId: PreparationTargetOption["id"] | null;
  eaterId: PreparationEaterOption["id"] | null;
  amount: MealFoodAmount | null;
};

const portionKey = (targetMealId: string, eaterId: string) =>
  `${targetMealId}:${eaterId}`;

function isCompleteDraft(row: PortionDraft): row is PortionDraft & {
  targetMealId: NonNullable<PortionDraft["targetMealId"]>;
  eaterId: NonNullable<PortionDraft["eaterId"]>;
} {
  return row.targetMealId != null && row.eaterId != null;
}

function draftIsValid(row: PortionDraft): boolean {
  return isCompleteDraft(row) && row.amount != null;
}

function hasDuplicateDraft(rows: PortionDraft[]): boolean {
  const keys = rows
    .filter(isCompleteDraft)
    .map((row) => portionKey(row.targetMealId, row.eaterId));
  return new Set(keys).size !== keys.length;
}

function removeCommand(
  portion: MealPreparation["portions"][number],
): PreparationSaveRequest["changes"][number] {
  return {
    action: "remove",
    mealId: portion.targetMeal.id,
    ledgerPartyId: portion.eater.id,
  };
}

function setCommand(
  row: PortionDraft & {
    targetMealId: NonNullable<PortionDraft["targetMealId"]>;
    eaterId: NonNullable<PortionDraft["eaterId"]>;
  },
): PreparationSaveRequest["changes"][number] {
  return {
    action: "set",
    mealId: row.targetMealId,
    ledgerPartyId: row.eaterId,
    amount: row.amount!,
    // The redesigned editor records an entered amount directly. The legacy
    // confirmation field stays in the wire contract, but is no longer a UI
    // state people have to manage.
    confirmed: true,
  };
}

export function PortionSheet({
  source,
  currentMealId,
  targetMeals,
  eaters,
  open,
  onOpenChange,
  onSave,
  isSaving = false,
  onUpdateDecisions,
  isUpdatingDecisions = false,
}: {
  source: MealPreparation;
  currentMealId: PreparationTargetOption["id"];
  targetMeals: PreparationTargetOption[];
  eaters: PreparationEaterOption[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (request: PreparationSaveRequest) => void | Promise<void>;
  isSaving?: boolean;
  onUpdateDecisions?: (decisions: RecipeDecisions) => void | Promise<void>;
  isUpdatingDecisions?: boolean;
}) {
  const firstTarget =
    targetMeals.find(
      (meal) => meal.id === currentMealId && meal.mealKind !== null,
    )?.id ??
    targetMeals.find((meal) => meal.mealKind !== null)?.id ??
    null;
  const firstEater = eaters[0]?.id ?? null;
  const draftSequence = useRef(0);
  const newDraft = (): PortionDraft => ({
    id: `${source.mealRecipeId}:draft:${draftSequence.current++}`,
    targetMealId: firstTarget,
    eaterId: firstEater,
    amount: null,
  });
  const [expectedYield, setExpectedYield] = useState(
    source.estimatedYieldGrams == null
      ? ""
      : String(source.estimatedYieldGrams),
  );
  const [actualYield, setActualYield] = useState(
    source.actualYieldGrams == null ? "" : String(source.actualYieldGrams),
  );
  const [rows, setRows] = useState<PortionDraft[]>(() =>
    source.portions.length
      ? source.portions.map((portion) => ({
          id: portionKey(portion.targetMeal.id, portion.eater.id),
          targetMealId: portion.targetMeal.id,
          eaterId: portion.eater.id,
          amount: portion.amount,
        }))
      : [newDraft()],
  );

  useEffect(() => {
    setRows((current) =>
      current.map((row) => ({
        ...row,
        targetMealId: row.targetMealId ?? firstTarget,
        eaterId: row.eaterId ?? firstEater,
      })),
    );
  }, [firstEater, firstTarget]);

  const yieldNumber = Number(actualYield);
  const yieldIsValid =
    actualYield === "" || (yieldNumber > 0 && Number.isInteger(yieldNumber));
  const expectedNumber = Number(expectedYield);
  const expectedIsValid =
    expectedYield === "" ||
    (expectedNumber > 0 && Number.isInteger(expectedNumber));
  const hasInvalidPortion = rows.some((row) => !draftIsValid(row));
  const hasDuplicatePortion = hasDuplicateDraft(rows);
  const canSave =
    yieldIsValid &&
    expectedIsValid &&
    !hasInvalidPortion &&
    !hasDuplicatePortion &&
    !isSaving;

  const sourceDate = useMemo(() => {
    return formatDateSpan(source.sourceMeal.date, null);
  }, [source.sourceMeal.date]);

  const updateRow = (index: number, patch: Partial<PortionDraft>) => {
    setRows((current) =>
      current.map((row, rowIndex) =>
        rowIndex === index ? { ...row, ...patch } : row,
      ),
    );
  };

  const submit = () => {
    if (!canSave) return;
    const currentKeys = new Set(
      rows
        .filter(isCompleteDraft)
        .map((row) => portionKey(row.targetMealId, row.eaterId)),
    );
    const removed = source.portions
      .filter(
        (portion) =>
          !currentKeys.has(portionKey(portion.targetMeal.id, portion.eater.id)),
      )
      .map(removeCommand);

    const changed = rows.filter(isCompleteDraft).flatMap((row) => {
      const original = source.portions.find(
        (portion) =>
          portion.targetMeal.id === row.targetMealId &&
          portion.eater.id === row.eaterId,
      );
      return original && amountsEqual(original.amount, row.amount)
        ? []
        : [setCommand(row)];
    });

    return onSave({
      mealRecipeId: source.mealRecipeId,
      estimatedYieldGrams: expectedYield === "" ? null : expectedNumber,
      actualYieldGrams: actualYield === "" ? null : yieldNumber,
      changes: [...removed, ...changed],
    });
  };

  return (
    <Overlay
      open={open}
      onOpenChange={onOpenChange}
      size="md"
      title={`Portions · ${source.recipe.name}`}
      description={`Prepared ${sourceDate} · ${source.preparedHere ? "cooked here" : "from another meal"}`}
      onCancel={() => onOpenChange(false)}
      primary={{
        label: "Save portions",
        pending: isSaving,
        disabled: !canSave,
        onClick: submit,
      }}
    >
      <Stack gap="lg">
        <YieldFields
          source={source}
          expectedYield={expectedYield}
          actualYield={actualYield}
          expectedNumber={expectedNumber}
          actualNumber={yieldNumber}
          expectedIsValid={expectedIsValid}
          actualIsValid={yieldIsValid}
          onExpectedChange={setExpectedYield}
          onActualChange={setActualYield}
          onUpdateDecisions={onUpdateDecisions}
          isUpdatingDecisions={isUpdatingDecisions}
        />
        <PeopleFields
          source={source}
          currentMealId={currentMealId}
          rows={rows}
          eaters={eaters}
          targetMeals={targetMeals}
          onAdd={() => setRows((current) => [...current, newDraft()])}
          onRemove={(index) =>
            setRows((current) =>
              current.filter((_, rowIndex) => rowIndex !== index),
            )
          }
          onUpdate={updateRow}
        />
      </Stack>
    </Overlay>
  );
}

function YieldFields({
  source,
  expectedYield,
  actualYield,
  expectedNumber,
  actualNumber,
  expectedIsValid,
  actualIsValid,
  onExpectedChange,
  onActualChange,
  onUpdateDecisions,
  isUpdatingDecisions = false,
}: {
  source: MealPreparation;
  expectedYield: string;
  actualYield: string;
  expectedNumber: number;
  actualNumber: number;
  expectedIsValid: boolean;
  actualIsValid: boolean;
  onExpectedChange: (value: string) => void;
  onActualChange: (value: string) => void;
  onUpdateDecisions?: (decisions: RecipeDecisions) => void | Promise<void>;
  isUpdatingDecisions?: boolean;
}) {
  const decisionSummary = useMemo(
    () => summarizeRecipeDecisions(source.decisions),
    [source.decisions],
  );
  return (
    <Stack gap="sm">
      <Row align="center" justify="between" gap="sm">
        <Stack gap={null}>
          <span className="text-sm font-medium">Yield</span>
          <Description size="xs">
            Measure the cooked batch once; cost and nutrition stay tied to this
            recipe occurrence.
          </Description>
        </Stack>
      </Row>
      <div className="grid grid-cols-2 gap-3">
        <Stack gap="xs">
          <Label htmlFor={`${source.mealRecipeId}-expected`}>
            Expected (g)
          </Label>
          <NumberInput
            id={`${source.mealRecipeId}-expected`}
            min={1}
            className="h-11 tabular-nums"
            value={draftNumber(expectedYield)}
            onValueChange={(value) => onExpectedChange(numberDraft(value))}
            aria-invalid={!expectedIsValid}
          />
        </Stack>
        <Stack gap="xs">
          <Label htmlFor={`${source.mealRecipeId}-actual`}>Made (g)</Label>
          <NumberInput
            id={`${source.mealRecipeId}-actual`}
            min={1}
            className="h-11 tabular-nums"
            placeholder="After cooking"
            value={draftNumber(actualYield)}
            onValueChange={(value) => onActualChange(numberDraft(value))}
            aria-invalid={!actualIsValid}
          />
        </Stack>
      </div>
      {expectedYield !== "" &&
      actualYield !== "" &&
      actualIsValid &&
      expectedIsValid ? (
        <Description size="xs">
          Made {actualYield} g vs {expectedYield} g estimated
          {actualNumber === expectedNumber
            ? " · on estimate"
            : ` · ${Math.abs(actualNumber - expectedNumber)} g ${actualNumber > expectedNumber ? "over" : "under"}`}
        </Description>
      ) : null}
      <Description size="xs">
        {source.actualYieldGrams == null && actualYield === ""
          ? "Made yield unlocks per-gram cost and nutrition estimates."
          : `Basis: ${yieldBasisLabel(source.yieldBasis)}.`}
      </Description>
      {(source.recipeServings || source.recipeYield) && (
        <Description size="xs">
          Recipe declares{" "}
          {[
            source.recipeServings
              ? countLabel(source.recipeServings, "serving")
              : null,
            source.recipeYield ? formatFoodAmount(source.recipeYield) : null,
          ]
            .filter(Boolean)
            .join(" · ")}
          .
        </Description>
      )}
      {decisionSummary.total > 0 && (
        <Panel tone="muted" className="py-2">
          <Stack gap="xs">
            <Row align="center" justify="between" gap="sm">
              <span className="text-xs font-medium text-foreground">
                Active recipe choices ({decisionSummary.total})
              </span>
              {onUpdateDecisions ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-1.5 text-2xs"
                  disabled={isUpdatingDecisions}
                  onClick={() => void onUpdateDecisions({})}
                >
                  Reset choices
                </Button>
              ) : null}
            </Row>
            <Row gap="xs" wrap align="center">
              {decisionSummary.entries.map(([linePath, entry]) => {
                const label = formatLineDecisionLabel(entry);
                return (
                  <Badge
                    key={linePath}
                    variant={
                      entry.subRecipeMode === "on_hand"
                        ? "positive"
                        : entry.excluded
                          ? "outline"
                          : "secondary"
                    }
                    size="sm"
                    className="gap-1 font-sans tracking-normal normal-case"
                  >
                    <span>{label}</span>
                    {onUpdateDecisions ? (
                      <button
                        type="button"
                        aria-label={`Clear ${label}`}
                        disabled={isUpdatingDecisions}
                        onClick={() =>
                          void onUpdateDecisions(
                            removeLineDecision(source.decisions, linePath),
                          )
                        }
                        className="inline-flex items-center rounded-sm hover:text-foreground disabled:opacity-50"
                      >
                        <XIcon className="size-3" />
                      </button>
                    ) : null}
                  </Badge>
                );
              })}
            </Row>
          </Stack>
        </Panel>
      )}
      <Disclosure
        summary="Recipe nutrition details"
        meta={
          decisionSummary.affectsNutrition ? "Adjusted for choices" : undefined
        }
        className="text-xs"
      >
        <div className="border-t pt-2">
          <MealNutritionEstimates totals={source.totals} />
        </div>
      </Disclosure>
    </Stack>
  );
}

function PeopleFields({
  source,
  currentMealId,
  rows,
  eaters,
  targetMeals,
  onAdd,
  onRemove,
  onUpdate,
}: {
  source: MealPreparation;
  currentMealId: PreparationTargetOption["id"];
  rows: PortionDraft[];
  eaters: PreparationEaterOption[];
  targetMeals: PreparationTargetOption[];
  onAdd: () => void;
  onRemove: (index: number) => void;
  onUpdate: (index: number, patch: Partial<PortionDraft>) => void;
}) {
  const indexedRows = rows.map((row, index) => ({ row, index }));
  const currentRows = indexedRows.filter(
    ({ row }) => row.targetMealId === currentMealId,
  );
  const otherRows = indexedRows.filter(
    ({ row }) => row.targetMealId !== currentMealId,
  );
  const renderRow = ({ row, index }: (typeof indexedRows)[number]) => (
    <PortionDraftRow
      key={row.id}
      source={source}
      row={row}
      index={index}
      eaters={eaters}
      targetMeals={targetMeals}
      canRemove={rows.length > 1 || source.portions.length > 0}
      onRemove={() => onRemove(index)}
      onUpdate={(patch) => onUpdate(index, patch)}
    />
  );

  return (
    <Stack gap="sm">
      <Row align="center" justify="between">
        <Stack gap={null}>
          <span className="text-sm font-medium">Who ate how much?</span>
          <Description size="xs">
            Enter the amount for this meal. Portions saved to another meal stay
            with that meal's date.
          </Description>
        </Stack>
        <Button type="button" variant="outline" size="sm" onClick={onAdd}>
          <PlusIcon className="size-4" />
          Add person
        </Button>
      </Row>
      <Stack gap="sm">
        {currentRows.map(renderRow)}
        {otherRows.length ? (
          <Panel tone="muted">
            <Disclosure
              summary="Other meals"
              meta={otherRows.length}
              keepMounted
            >
              <Stack gap="sm" className="pt-1">
                {otherRows.map(renderRow)}
              </Stack>
            </Disclosure>
          </Panel>
        ) : null}
      </Stack>
    </Stack>
  );
}

function PortionDraftRow({
  source,
  row,
  index,
  eaters,
  targetMeals,
  canRemove,
  onRemove,
  onUpdate,
}: {
  source: MealPreparation;
  row: PortionDraft;
  index: number;
  eaters: PreparationEaterOption[];
  targetMeals: PreparationTargetOption[];
  canRemove: boolean;
  onRemove: () => void;
  onUpdate: (patch: Partial<PortionDraft>) => void;
}) {
  const queryClient = useQueryClient();
  useEntityMetadata("meal");
  useEntityMetadata("ledgerParty");
  const suggestedUnits = useMemo(
    () => (source.recipeYield ? [source.recipeYield.unit] : []),
    [source.recipeYield],
  );
  const eaterItems = useMemo(
    () =>
      eaters.map((eater) =>
        buildRecordComboboxItem(queryClient, "ledgerParty", eater),
      ),
    [eaters, queryClient],
  );
  const mealItems = useMemo(
    () =>
      targetMeals.map((meal) => {
        // `mealLabel` already names the day; the row's date projection would
        // repeat it.
        const { id, shortcode, thumb } = buildRecordComboboxItem(
          queryClient,
          "meal",
          meal,
        );
        return {
          id,
          shortcode,
          thumb,
          name:
            meal.mealKind === null
              ? `${mealLabel(meal)} · ${meal.mealKindEmptyLabel}`
              : mealLabel(meal),
          ...(meal.mealKind === null
            ? { disabledReason: `Meal kind: ${meal.mealKindEmptyLabel}` }
            : {}),
        };
      }),
    [targetMeals, queryClient],
  );
  return (
    <div className="space-y-2 border border-[var(--border)] bg-sheet p-3">
      <Row align="center" justify="between" gap="sm">
        <span className="text-xs font-medium text-muted-foreground">
          Person {index + 1}
        </span>
        <RemoveButton
          type="button"
          size="icon"
          aria-label={`Remove person ${index + 1}`}
          onClick={onRemove}
          disabled={!canRemove}
        />
      </Row>
      <div className="grid gap-2 sm:grid-cols-[1fr_1fr_minmax(11rem,0.9fr)]">
        <Picker
          mode="choose"
          entity="ledgerParty"
          items={eaterItems}
          value={eaterItems.find((item) => item.id === row.eaterId) ?? null}
          setValue={(item) => onUpdate({ eaterId: item?.id ?? null })}
          label="Eater"
          placeholder="Choose person"
          className="min-w-0"
        />
        <Picker
          mode="choose"
          entity="meal"
          items={mealItems}
          value={mealItems.find((item) => item.id === row.targetMealId) ?? null}
          setValue={(item) => onUpdate({ targetMealId: item?.id ?? null })}
          label="Meal"
          placeholder="Choose meal"
          className="min-w-0"
        />
        <FoodAmountEditor
          id={`${source.mealRecipeId}-amount-${index}`}
          amount={row.amount}
          onChange={(amount) => onUpdate({ amount })}
          sourceKind="recipe"
          suggestedUnits={suggestedUnits}
          estimate={
            row.amount
              ? calculateFoodAmount(row.amount, {
                  kind: "recipe",
                  batch: source.totals,
                  yieldBasis: source.yieldBasis,
                  recipeYield: source.recipeYield,
                  servings: source.recipeServings,
                  scale: source.scale,
                })
              : null
          }
        />
      </div>
    </div>
  );
}

function amountsEqual(
  first: MealFoodAmount,
  second: MealFoodAmount | null,
): boolean {
  return (
    second != null && first.value === second.value && first.unit === second.unit
  );
}

function yieldBasisLabel(basis: MealPreparationYieldBasis): string {
  const labels = {
    actual: "actual measured yield",
    estimated: "estimated mass yield",
    recipe: "recipe mass yield",
    missing: "no mass yield recorded",
  } as const;
  return labels[basis.kind];
}
