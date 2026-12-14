import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  parseShortcodeFor,
  type MealShortcode,
  type RecipeShortcode,
} from "@cubby/schemas/identifiers";
import {
  MEAL_TYPE_LABELS,
  mealTypeSchema,
  type MealType,
} from "@cubby/schemas/meal-classification";
import { getErrorMessage } from "@cubby/shared";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";

import { entityMutationOptionsFactory } from "~/entity/entity-contracts";
import { HealthArchive } from "~/features/health/health-archive";
import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { shiftPlainDate } from "~/lib/household-date";
import { useHouseholdToday } from "~/lib/use-household-today";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { Picker } from "~/ui/forms/picker";
import { AddIcon } from "~/ui/icons/add.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Input } from "~/ui/primitives/input";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "~/ui/primitives/tabs";
import { Overlay } from "~/ui/surfaces/overlay";
import { PrevNextButtons } from "~/ui/surfaces/prev-next-buttons";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { AddFoodDialog } from "./add-food-dialog";
import { NutritionSummary } from "./meal-nutrition-summary";
import { RecipeFoodDialog } from "./meal-preparation/recipe-food-dialog";

export function DailyNutrition({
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
  const [adding, setAdding] = useState(false);
  const move = (days: number) =>
    onDateChange(shiftPlainDate(selectedDate, days));
  return (
    <Tabs defaultValue="diary">
      <TabsList variant="line" aria-label="Nutrition">
        <TabsTrigger value="diary">Diary</TabsTrigger>
        <TabsTrigger value="health">Health</TabsTrigger>
      </TabsList>
      <TabsContent value="health">
        <HealthArchive />
      </TabsContent>
      <TabsContent value="diary">
        <Stack gap="lg">
          <Row justify="between" gap="md" className="flex-wrap">
            <Row gap="sm" className="flex-wrap">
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
              <Button
                variant="ghost"
                className="min-h-11"
                onClick={() => onDateChange(today)}
              >
                Today
              </Button>
              {selectedDate > today && <Badge variant="outline">Planned</Badge>}
            </Row>
            <Button className="min-h-11" onClick={() => setAdding(true)}>
              <AddIcon className="size-4" />
              Add food
            </Button>
          </Row>
          <NutritionSummary input={{ date: selectedDate }} />
          {adding && (
            <DailyAddFood
              key={selectedDate}
              date={selectedDate}
              onClose={() => setAdding(false)}
            />
          )}
        </Stack>
      </TabsContent>
    </Tabs>
  );
}

function DailyAddFood({
  date,
  onClose,
}: {
  date: string;
  onClose: () => void;
}) {
  const choices = useQuery(meal.getNutrition.queryOptions({ date }));
  const [target, setTarget] = useState<MealShortcode | null>(null);
  const [newMeal, setNewMeal] = useState(false);
  const [name, setName] = useState("");
  const [mealType, setMealType] = useState<MealType>("snack");
  const [recipeId, setRecipeId] = useState<RecipeShortcode | null>(null);
  const create = useMutation(
    entityMutationOptionsFactory(
      "meal",
      "create",
    )({
      onSuccess: (created) => setTarget(parseShortcodeFor("meal", created.id)),
    }),
  );
  if (target)
    return recipeId ? (
      <RecipeFoodDialog
        mealId={target}
        date={date}
        recipeId={recipeId}
        onClose={onClose}
      />
    ) : (
      <AddFoodDialog
        mealId={target}
        date={date}
        open
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
        onRecipe={setRecipeId}
      />
    );
  return (
    <Overlay
      open
      onOpenChange={(open) => {
        if (!open && !create.isPending) onClose();
      }}
      title="Add food to a meal"
      description={`Choose an occasion for ${date}.`}
    >
      <Stack gap="md">
        {choices.error && (
          <p role="alert" className="text-sm text-destructive">
            {getErrorMessage(choices.error)}
          </p>
        )}
        {choices.isLoading && <output>Loading meals…</output>}
        {choices.data?.meals.map((m) => (
          <Button
            key={m.id}
            variant="outline"
            className="min-h-11 justify-start"
            onClick={() => setTarget(m.id)}
          >
            {m.name ??
              (fieldValueOf(m.fields.mealType)
                ? MEAL_TYPE_LABELS[fieldValueOf(m.fields.mealType)!]
                : "Meal")}
          </Button>
        ))}
        {!newMeal ? (
          <Button
            className="min-h-11"
            variant="outline"
            onClick={() => setNewMeal(true)}
          >
            <AddIcon className="size-4" />
            New meal or snack
          </Button>
        ) : (
          <>
            <Picker
              mode="choose"
              label="Occasion"
              options={mealTypeSchema.options.map((value) => ({
                value,
                label: MEAL_TYPE_LABELS[value],
              }))}
              value={mealType}
              onValueChange={(value) => {
                if (value) setMealType(mealTypeSchema.parse(value));
              }}
              clearable={false}
            />
            <label
              htmlFor="nutrition-new-meal-name"
              className="grid gap-2 text-sm"
            >
              Name (optional)
              <Input
                className="min-h-11"
                value={name}
                onChange={(event) => setName(event.target.value)}
                id="nutrition-new-meal-name"
                placeholder="e.g. Afternoon snack"
              />
            </label>
            {create.error && (
              <p role="alert" className="text-sm text-destructive">
                {getErrorMessage(create.error)}
              </p>
            )}
            <Button
              className="min-h-11"
              disabled={create.isPending}
              onClick={() =>
                create.mutate({
                  date,
                  name: name.trim() || null,
                  mealType,
                  mealKind: "cooked",
                })
              }
            >
              {create.isPending ? "Creating…" : "Continue to food"}
            </Button>
          </>
        )}
      </Stack>
    </Overlay>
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
          View day
        </Link>
      }
    >
      <NutritionSummary input={{ date: today }} compact />
    </Section>
  );
}
