import type {
  DiaryHistorySubject,
  DiaryPersonHistory,
  DiaryRecipeUsage,
} from "@cubby/schemas/diary";
import type { MealFoodAmount } from "@cubby/schemas/meal";
import {
  defaultSlotForHour,
  MEAL_TYPE_LABELS,
  mealTypeValues,
  type MealType,
} from "@cubby/schemas/meal-classification";
import { FOOD_HISTORY_DAYS } from "@cubby/schemas/values/client-constants";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "sonner";

import {
  FoodAmountEditor,
  formatFoodAmount,
} from "~/domains/meal/ui/food-amount-editor";
import { RecipeLogEditor } from "~/domains/meal/ui/recipe-log-editor";
import { useInvalidateMeals } from "~/domains/meal/ui/use-meal-mutations";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { diary } from "~/integrations/tanstack-query/generated/domains/diary.gen";
import { formatDateSpan } from "~/lib/date-span";
import { householdHour, householdLocalDate } from "~/lib/household-date";
import { formatCount } from "~/lib/number-format";
import { Alert, AlertDescription } from "~/ui/primitives/alert";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Overlay } from "~/ui/surfaces/overlay";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

export function FoodHistory({ subject }: { subject: DiaryHistorySubject }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <Button
        variant="ghost"
        size="xs"
        className="text-xs text-link"
        onClick={() => setOpen(true)}
      >
        Food history
      </Button>
      {open && (
        <Overlay
          open
          onOpenChange={setOpen}
          placement="panel"
          title="Food history"
          description={`Direct servings in the last ${FOOD_HISTORY_DAYS} days and recipes that use this food.`}
        >
          <HistoryContents subject={subject} />
        </Overlay>
      )}
    </div>
  );
}

function HistoryContents({ subject }: { subject: DiaryHistorySubject }) {
  const history = useQuery({
    ...diary.foodHistory.queryOptions({ subject }),
    gcTime: 0,
  });
  if (history.isError)
    return (
      <InlineLoadFailure
        error={history.error}
        onRetry={() => void history.refetch()}
      />
    );
  if (!history.data) return <LoadingLine label="Loading food history…" />;
  const { name, people, usedInRecipes, usedInRecipeCount } = history.data;
  const usages = new Map<string, DiaryRecipeUsage & { occurrences: number }>();
  const shownRecipeCount = new Set(usedInRecipes.map((usage) => usage.recipeId))
    .size;
  for (const usage of usedInRecipes) {
    const key = JSON.stringify([
      usage.recipeId,
      usage.sectionName,
      usage.role,
      usage.quantityText,
    ]);
    const existing = usages.get(key);
    if (existing) existing.occurrences++;
    else usages.set(key, { ...usage, occurrences: 1 });
  }
  return (
    <Stack gap="lg">
      <h3 className="font-semibold">{name}</h3>
      {people.length === 0 && (
        <Description>No servings recorded in this period.</Description>
      )}
      {people.map((person) => (
        <Stack gap="sm" key={person.eater.id}>
          <div>
            <h4 className="font-medium">{person.eater.name}</h4>
            <Description>
              {countLabel(person.timesEaten, "serving")} eaten
              {person.timesPlanned > 0 && ` · ${person.timesPlanned} planned`}
              {person.typicalAmount &&
                ` · Usually ${formatFoodAmount(person.typicalAmount)}`}
            </Description>
          </div>
          {subject.kind === "recipe" ? (
            <LogRecipeAgain
              recipeId={subject.recipeId}
              name={name}
              person={person}
            />
          ) : (
            person.typicalAmount && (
              <LogAgain
                subject={subject}
                person={person}
                initial={person.typicalAmount}
              />
            )
          )}
          <ul className="divide-y divide-hairline-soft">
            {person.entries.map((entry) => (
              <li key={entry.id ?? entry.mealRecipeId}>
                <Link
                  to="/meals"
                  search={{ view: "nutrition", date: entry.date }}
                  className="flex min-h-11 flex-wrap items-center justify-between gap-x-3 py-1 text-sm hover:underline"
                >
                  <span className="text-link">
                    {formatDateSpan(entry.date, null)}
                    {entry.mealType && ` · ${MEAL_TYPE_LABELS[entry.mealType]}`}
                  </span>
                  <span className="tabular-nums">
                    {entry.intakeState === "assumed_eaten"
                      ? "Assumed eaten"
                      : entry.intakeState === "planned"
                        ? "Planned"
                        : entry.intakeState === "skipped"
                          ? "Skipped"
                          : "Logged"}
                    {entry.amount && ` · ${formatFoodAmount(entry.amount)}`}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
          {person.truncated && (
            <Description>
              Showing the latest {person.entries.length} entries.
            </Description>
          )}
        </Stack>
      ))}
      {usedInRecipeCount > 0 && (
        <section
          aria-label="Used in recipes"
          className="border-t border-border pt-3"
        >
          <h4 className="text-sm font-medium">Used in recipes</h4>
          <Description size="xs">
            {shownRecipeCount < usedInRecipeCount
              ? `Showing uses from ${formatCount(shownRecipeCount)} of ${countLabel(usedInRecipeCount, "recipe")}.`
              : countLabel(usedInRecipeCount, "recipe")}
          </Description>
          <ul className="divide-y divide-hairline-soft">
            {[...usages].map(
              ([
                key,
                {
                  recipeId,
                  name,
                  sectionName,
                  role,
                  quantityText,
                  occurrences,
                },
              ]) => (
                <li
                  key={key}
                  className="flex flex-wrap items-center gap-x-2 gap-y-1 py-2"
                >
                  <EntityRefLink
                    entity="recipe"
                    data={{ id: recipeId, name }}
                  />
                  <Description size="xs">
                    {[
                      sectionName,
                      role === "option" ? "Alternative" : "Primary ingredient",
                      quantityText,
                      occurrences > 1
                        ? countLabel(occurrences, "occurrence")
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </Description>
                </li>
              ),
            )}
          </ul>
        </section>
      )}
    </Stack>
  );
}

function LogRecipeAgain({
  recipeId,
  name,
  person,
}: {
  recipeId: Extract<DiaryHistorySubject, { kind: "recipe" }>["recipeId"];
  name: string;
  person: DiaryPersonHistory;
}) {
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState(false);
  const [slot, setSlot] = useState<MealType>(() =>
    defaultSlotForHour(householdHour()),
  );
  if (!editing)
    return (
      <div>
        <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
          Log again
        </Button>
      </div>
    );
  return (
    <Stack gap="sm">
      <MealSlotPicker slot={slot} onChange={setSlot} disabled={pending} />
      <RecipeLogEditor
        key={slot}
        recipeId={recipeId}
        name={name}
        date={householdLocalDate()}
        mealType={slot}
        eaters={[person.eater]}
        fallbackAmount={person.typicalAmount}
        onPendingChange={setPending}
        onSaved={() => setEditing(false)}
        onCancel={() => setEditing(false)}
      />
    </Stack>
  );
}

function MealSlotPicker({
  slot,
  onChange,
  disabled,
}: {
  slot: MealType;
  onChange: (slot: MealType) => void;
  disabled?: boolean;
}) {
  return (
    <Row wrap gap="xs">
      {mealTypeValues.map((type) => (
        <Button
          key={type}
          size="sm"
          aria-pressed={slot === type}
          disabled={disabled}
          variant={slot === type ? "default" : "outline"}
          onClick={() => onChange(type)}
        >
          {MEAL_TYPE_LABELS[type]}
        </Button>
      ))}
    </Row>
  );
}

function LogAgain({
  subject,
  person,
  initial,
}: {
  subject: Exclude<DiaryHistorySubject, { kind: "recipe" }>;
  person: DiaryPersonHistory;
  initial: MealFoodAmount;
}) {
  const [editing, setEditing] = useState(false);
  const [slot, setSlot] = useState<MealType>(() =>
    defaultSlotForHour(householdHour()),
  );
  const [amount, setAmount] = useState<MealFoodAmount | null>(initial);
  const [valid, setValid] = useState(true);
  const date = householdLocalDate();
  const invalidate = useInvalidateMeals();
  const repeat = useMutation({
    ...diary.log.mutationOptions(),
    onSuccess: () => {
      setEditing(false);
      toast.success(
        `Logged for ${person.eater.name} at ${MEAL_TYPE_LABELS[slot].toLowerCase()}`,
      );
    },
    onSettled: () => invalidate(),
  });
  if (!editing)
    return (
      <div>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            setAmount(initial);
            setSlot(defaultSlotForHour(householdHour()));
            setValid(true);
            setEditing(true);
          }}
        >
          Log again
        </Button>
      </div>
    );
  return (
    <fieldset disabled={repeat.isPending} className="space-y-3">
      <legend className="text-sm font-medium">Log for today</legend>
      <MealSlotPicker slot={slot} onChange={setSlot} />
      <FoodAmountEditor
        sourceKind={subject.kind}
        amount={amount}
        onChange={setAmount}
        onValidityChange={setValid}
      />
      {repeat.error && (
        <Alert variant="destructive">
          <AlertDescription>
            {getErrorMessage(repeat.error)}{" "}
            <Link
              to="/meals"
              search={{ view: "nutrition", date }}
              className="text-link"
            >
              Open Diary
            </Link>
          </AlertDescription>
        </Alert>
      )}
      <Row gap="sm">
        <Button
          disabled={!amount || !valid || repeat.isPending}
          onClick={() => {
            if (!amount || !valid) return;
            const base = {
              ledgerPartyId: person.eater.id,
              amount,
              isEstimate: false,
            };
            repeat.mutate({
              date,
              mealType: slot,
              entries: [
                subject.kind === "product"
                  ? {
                      ...base,
                      sourceKind: "product",
                      productId: subject.productId,
                    }
                  : {
                      ...base,
                      sourceKind: "ingredient",
                      ingredientId: subject.ingredientId,
                    },
              ],
            });
          }}
        >
          Log serving
        </Button>
        <Button
          variant="ghost"
          onClick={() => {
            repeat.reset();
            setEditing(false);
          }}
        >
          Cancel
        </Button>
      </Row>
    </fieldset>
  );
}
