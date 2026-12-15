import type {
  DiaryHistorySubject,
  DiaryPersonHistory,
} from "@cubby/schemas/diary";
import type { MealFoodAmount } from "@cubby/schemas/meal";
import {
  MEAL_TYPE_LABELS,
  mealTypeValues,
  type MealType,
} from "@cubby/schemas/meal-classification";
import { getErrorMessage } from "@cubby/shared";
import { countLabel } from "@cubby/shared/pluralize";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "sonner";

import { defaultSlotForHour } from "~/features/meal/diary-model";
import {
  FoodAmountEditor,
  formatFoodAmount,
} from "~/features/meal/food-amount-editor";
import { useInvalidateMeals } from "~/features/meal/use-meal-mutations";
import { diary } from "~/integrations/tanstack-query/generated/domains/diary.gen";
import { formatDateSpan } from "~/lib/date-span";
import { householdHour, householdLocalDate } from "~/lib/household-date";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Overlay } from "~/ui/surfaces/overlay";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

export function FoodHistory({ subject }: { subject: DiaryHistorySubject }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        Food history
      </Button>
      {open && (
        <Overlay
          open
          onOpenChange={setOpen}
          placement="panel"
          title="Food history"
          description="Direct servings recorded in the Diary over the last 180 days."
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
      <div role="alert">
        {getErrorMessage(history.error)}{" "}
        <Button variant="link" onClick={() => void history.refetch()}>
          Try again
        </Button>
      </div>
    );
  if (!history.data) return <output>Loading food history…</output>;
  const { name, people } = history.data;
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
          {subject.kind !== "recipe" && person.typicalAmount && (
            <LogAgain
              subject={subject}
              person={person}
              initial={person.typicalAmount}
            />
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
    </Stack>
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
        <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
          Log again
        </Button>
      </div>
    );
  return (
    <fieldset disabled={repeat.isPending} className="space-y-3">
      <legend className="text-sm font-medium">Log for today</legend>
      <Row wrap gap="xs">
        {mealTypeValues.map((type) => (
          <Button
            key={type}
            size="sm"
            aria-pressed={slot === type}
            variant={slot === type ? "default" : "outline"}
            onClick={() => setSlot(type)}
          >
            {MEAL_TYPE_LABELS[type]}
          </Button>
        ))}
      </Row>
      <FoodAmountEditor
        sourceKind={subject.kind}
        amount={amount}
        onChange={setAmount}
        onValidityChange={setValid}
      />
      {repeat.error && (
        <div role="alert">
          {getErrorMessage(repeat.error)}{" "}
          <Link
            to="/meals"
            search={{ view: "nutrition", date }}
            className="text-link"
          >
            Open Diary
          </Link>
        </div>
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
