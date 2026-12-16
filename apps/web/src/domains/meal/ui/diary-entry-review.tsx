import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type {
  IngredientShortcode,
  MealFoodEntryId,
  ProductShortcode,
} from "@cubby/schemas/identifiers";
import { MEAL_TYPE_LABELS } from "@cubby/schemas/meal-classification";
import type {
  EntryChangeOut,
  IntakeRangeOut,
  MealEntryChange,
} from "@cubby/schemas/meal-entry-change";
import {
  mealFoodAmount,
  type MealFoodAmount,
} from "@cubby/schemas/meal-shared";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import {
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { EntityReferencePicker } from "~/entity/picker/entity-reference-picker";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { formatCalendarDay } from "~/lib/date-format";
import { shiftPlainDate } from "~/lib/household-date";
import { formatEstimate } from "~/lib/nutrition-format";
import type { ComboboxItem } from "~/ui/forms/combobox-types";
import { NumberInput } from "~/ui/forms/number-input";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Input } from "~/ui/primitives/input";
import { Overlay } from "~/ui/surfaces/overlay";

import {
  EntryChangePreview,
  OriginalEntryEvidence,
  reviewNutrient,
} from "./diary-entry-review-preview";
import type { DiaryEater, DirectFood } from "./diary-meal-entry";
import { formatFoodAmount } from "./food-amount-editor";

export type DiaryEntryReviewRequest =
  | {
      kind: "relink";
      food: Extract<DirectFood, { sourceKind: "manual" }>;
      eater: DiaryEater;
    }
  | { kind: "resolveDuplicates"; food: DirectFood; eater: DiaryEater };

type Review = { change: MealEntryChange; result: EntryChangeOut };
type RangeRow = IntakeRangeOut["items"][number];
type ReviewRow = Omit<
  Pick<
    RangeRow,
    | "date"
    | "mealId"
    | "mealType"
    | "name"
    | "amount"
    | "evidence"
    | "intakeState"
    | "sourceKind"
  >,
  "sourceKind"
> & {
  sourceKind: DirectFood["sourceKind"];
  id: MealFoodEntryId;
  calories: string;
};
type AmountDraft = { quantity: string; unit: string };

const DIRECT_SOURCES = ["manual", "product", "ingredient"] as const;
const pageCursor = z.string().nullable();
const READBACK_BATCH_SIZE = 4;
const SOURCE_LABELS = {
  manual: "Manual food",
  product: "Product",
  ingredient: "Ingredient",
} as const;
const INTAKE_LABELS = {
  logged: "Eaten",
  assumed_eaten: "Assumed eaten",
  planned: "Planned",
  skipped: "Skipped",
} as const;

function matchingFood(row: RangeRow, food: DirectFood): boolean {
  if (row.sourceKind === "recipe") return false;
  if (food.sourceKind === "product" && row.sourceKind === "product")
    return row.productId === food.productId;
  if (food.sourceKind === "ingredient" && row.sourceKind === "ingredient")
    return row.ingredientId === food.ingredientId;
  const normalize = (name: string) =>
    name.trim().toLowerCase().replace(/\s+/gu, " ");
  return normalize(row.name) === normalize(food.name);
}

function ReviewRowDetails({ row }: { row: ReviewRow }) {
  return (
    <div className="min-w-0 space-y-1">
      <p className="m-0 text-sm font-medium break-words">{row.name}</p>
      <p className="m-0 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <span>{formatCalendarDay(row.date, "dateShort")}</span>
        <EntityRefLink
          entity="meal"
          id={row.mealId}
          name={row.mealType ? MEAL_TYPE_LABELS[row.mealType] : "Meal"}
        />
        <span>{SOURCE_LABELS[row.sourceKind]}</span>
        <span>{INTAKE_LABELS[row.intakeState]}</span>
        <span>
          {row.amount ? formatFoodAmount(row.amount) : "Amount missing"}
        </span>
        <span>{row.calories}</span>
      </p>
      {row.evidence ? <OriginalEntryEvidence evidence={row.evidence} /> : null}
    </div>
  );
}

function matchingRows(
  pages: IntakeRangeOut[],
  anchor: ReviewRow,
  food: DirectFood,
  selected: ReviewRow[],
) {
  const matches = new Map<MealFoodEntryId, ReviewRow>();
  for (const page of pages) {
    for (const row of page.items) {
      if (
        row.entry.entryKind !== "food" ||
        row.entry.id === anchor.id ||
        row.sourceKind === "recipe" ||
        !matchingFood(row, food)
      )
        continue;
      if (matches.has(row.entry.id)) continue;
      matches.set(row.entry.id, {
        ...row,
        id: row.entry.id,
        sourceKind: row.sourceKind,
        calories: reviewNutrient(row.nutrition.kcal, "kcal"),
      });
    }
  }
  // A refresh can drop a checked row. Leave its control available so the
  // person can deselect it, then validate selected rows against the preview.
  for (const row of selected) {
    if (!matches.has(row.id)) matches.set(row.id, row);
  }
  return matches;
}
function verifiedAmounts(
  relink: boolean,
  affected: ReviewRow[],
  amounts: Partial<Record<MealFoodEntryId, AmountDraft>>,
) {
  const parsedAmounts = new Map<MealFoodEntryId, MealFoodAmount>();
  let invalidAmount = false;
  if (relink) {
    for (const row of affected) {
      const draft = amounts[row.id];
      if (!draft) continue;
      const parsed = mealFoodAmount.safeParse({
        value: Number(draft.quantity),
        unit: draft.unit,
      });
      if (parsed.success) parsedAmounts.set(row.id, parsed.data);
      else invalidAmount = true;
    }
  }
  return { parsedAmounts, invalidAmount };
}

function reviewRange(eater: DiaryEater, date: string, relink: boolean) {
  return {
    partyId: eater.id,
    from: relink ? shiftPlainDate(date, -45) : date,
    to: relink ? shiftPlainDate(date, 45) : date,
    sourceKinds: relink ? ["manual" as const] : [...DIRECT_SOURCES],
    nutrition: "kcal" as const,
    limit: 50,
  };
}

export function DiaryEntryReview({
  request,
  onClose,
}: {
  request: DiaryEntryReviewRequest;
  onClose: () => void;
}) {
  const { kind, food, eater } = request;
  const relink = kind === "relink";
  const date = food.meal.date;
  const client = useQueryClient();
  const [showHistory, setShowHistory] = useState(false);
  const [targetKind, setTargetKind] = useState<"product" | "ingredient">(
    "product",
  );
  const [product, setProduct] = useState<ComboboxItem<ProductShortcode> | null>(
    null,
  );
  const [ingredient, setIngredient] =
    useState<ComboboxItem<IngredientShortcode> | null>(null);
  const [selected, setSelected] = useState<ReviewRow[]>([]);
  const [amounts, setAmounts] = useState<
    Partial<Record<MealFoodEntryId, AmountDraft>>
  >({});
  const [review, setReview] = useState<Review>();
  const [approvedFingerprint, setApprovedFingerprint] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const applyChange = useMutation(
    meal.applyEntryChange.mutationOptions({ retry: false }),
  );
  const range = reviewRange(eater, date, relink);
  const history = useInfiniteQuery({
    ...meal.intakeRange.infiniteQueryOptions(range, {
      pageParamSchema: pageCursor,
      initialPageParam: null,
      getNextPageParam: (page) => page.nextCursor ?? undefined,
      page: (input, cursor) => ({ ...input, cursor: cursor ?? undefined }),
    }),
    enabled: !relink || showHistory,
  });
  const anchor: ReviewRow = {
    id: food.id,
    date,
    mealId: food.meal.id,
    mealType: fieldValueOf(food.meal.fields.mealType) ?? null,
    name: food.name,
    amount: food.amount,
    evidence: food.evidence ?? null,
    sourceKind: food.sourceKind,
    intakeState: food.intakeState,
    calories: formatEstimate(food.totals.nutrition.kcal, "kcal"),
  };
  const matches = matchingRows(
    history.data?.pages ?? [],
    anchor,
    food,
    selected,
  );
  const target: Extract<MealEntryChange, { kind: "relink" }>["target"] | null =
    targetKind === "product"
      ? product && { kind: "product", productId: product.id }
      : ingredient && { kind: "ingredient", ingredientId: ingredient.id };
  const affected = [anchor, ...selected];
  const { parsedAmounts, invalidAmount } = verifiedAmounts(
    relink,
    affected,
    amounts,
  );
  const selectionLimit = relink ? 49 : 20;

  function toggleRow(row: ReviewRow, checked: boolean) {
    if (checked) {
      setSelected((current) =>
        current.length < selectionLimit &&
        !current.some(({ id }) => id === row.id)
          ? [...current, row]
          : current,
      );
    } else {
      setSelected((current) => current.filter(({ id }) => id !== row.id));
      setAmounts((current) => ({ ...current, [row.id]: undefined }));
    }
  }

  async function preview() {
    if (busy || (relink ? !target || invalidAmount : selected.length === 0))
      return;
    const ref = (row: ReviewRow) => ({
      entryKind: "food" as const,
      id: row.id,
      mealId: row.mealId,
    });
    const change: MealEntryChange =
      relink && target
        ? {
            kind: "relink",
            target,
            entries: affected.map(({ id }) => ({
              id,
              amount: parsedAmounts.get(id),
            })),
          }
        : {
            kind: "resolveDuplicates",
            keep: ref(anchor),
            remove: selected.map(ref),
          };
    setBusy(true);
    setError(undefined);
    setApprovedFingerprint(undefined);
    try {
      const result = await meal.previewEntryChange.call(
        { change },
        { consistency: "strong" },
      );
      const matchesSelection =
        result.rows.length === affected.length &&
        affected.every((expected) =>
          result.rows.some(
            (row) =>
              row.entry.entryKind === "food" &&
              row.entry.id === expected.id &&
              row.entry.mealId === expected.mealId &&
              row.eater.id === eater.id &&
              row.date === expected.date &&
              row.before.sourceKind === expected.sourceKind &&
              row.before.name === expected.name,
          ),
        );
      if (!matchesSelection) {
        setError(
          "A selected entry changed. Close this review and reopen it from the Diary.",
        );
        void invalidateOperationTags(client, ripple.meal);
        return;
      }
      setReview({ change, result });
    } catch (cause) {
      setError(getErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (
      busy ||
      !review?.result.canApply ||
      !approvedFingerprint ||
      approvedFingerprint !== review.result.fingerprint
    )
      return;
    setBusy(true);
    setError(undefined);
    const { change, result } = review;
    setApprovedFingerprint(undefined);
    try {
      await applyChange.mutateAsync({
        change,
        expectedFingerprint: result.fingerprint,
      });
    } catch (cause) {
      setReview(undefined);
      setError(
        `${getErrorMessage(cause)} Preview the current entries before trying again.`,
      );
      setBusy(false);
      void invalidateOperationTags(client, ripple.meal);
      return;
    }

    try {
      // The registered mutation already invalidated meal-derived queries.
      const days = [...new Set(result.impact.map((impact) => impact.date))];
      for (let start = 0; start < days.length; start += READBACK_BATCH_SIZE) {
        const batch = days.slice(start, start + READBACK_BATCH_SIZE);
        await Promise.all(
          batch.map(async (changedDate) => {
            const input = { date: changedDate };
            const day = await meal.getNutrition.call(input, {
              consistency: "strong",
            });
            const foods =
              day.people.find((person) => person.eater.id === eater.id)
                ?.foods ?? [];
            for (const row of result.rows) {
              const entry = row.entry;
              if (row.date !== changedDate || entry.entryKind !== "food")
                continue;
              const current = foods.find(
                (item) => item.sourceKind !== "recipe" && item.id === entry.id,
              );
              let confirmed =
                row.action === "remove"
                  ? current == null
                  : current?.meal.id === entry.mealId;
              if (change.kind === "relink") {
                const target = change.target;
                const linked =
                  target.kind === "product"
                    ? current?.sourceKind === "product" &&
                      current.productId === target.productId
                    : current?.sourceKind === "ingredient" &&
                      current.ingredientId === target.ingredientId;
                confirmed =
                  confirmed &&
                  linked &&
                  current?.amount?.value === row.after?.amount?.value &&
                  current?.amount?.unit === row.after?.amount?.unit;
              }
              if (!confirmed)
                throw new Error(
                  "Diary entries did not match the saved review.",
                );
            }
            client.setQueryData(meal.getNutrition.queryKey(input), day);
          }),
        );
      }
      toast.success(relink ? "Diary entries linked" : "Duplicates removed");
    } catch (error) {
      // The write was acknowledged. A failed read-back must not offer to apply it again.
      toast.warning(
        "Changes saved, but the Diary could not be verified. Reload to check the entries.",
        { description: getErrorMessage(error) },
      );
    } finally {
      setBusy(false);
      onClose();
    }
  }

  return (
    <Overlay
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      size="lg"
      title={relink ? "Link diary food" : "Review duplicate entries"}
      description={`${food.name} · ${eater.name}`}
      error={error}
      onCancel={onClose}
      primary={
        review
          ? {
              label: relink
                ? "Link reviewed entries"
                : "Remove reviewed duplicates",
              pending: busy,
              disabled:
                !review.result.canApply ||
                approvedFingerprint !== review.result.fingerprint,
              variant: relink ? "default" : "destructive",
              onClick: save,
            }
          : {
              label: "Preview changes",
              pendingLabel: "Preparing preview…",
              pending: busy,
              disabled: relink
                ? !target || invalidAmount
                : selected.length === 0,
              onClick: preview,
            }
      }
    >
      {review ? (
        <div className="space-y-4">
          {review.change.kind === "relink" ? (
            <div className="space-y-1">
              <p className="m-0 flex flex-wrap items-baseline gap-2 text-sm">
                <span className="font-medium">Link to</span>
                {review.change.target.kind === "product" ? (
                  <EntityRefLink
                    entity="product"
                    id={review.change.target.productId}
                    name={review.result.rows[0]?.after?.name ?? "Product"}
                  />
                ) : (
                  <EntityRefLink
                    entity="ingredient"
                    id={review.change.target.ingredientId}
                    name={review.result.rows[0]?.after?.name ?? "Ingredient"}
                  />
                )}
              </p>
              <p className="m-0 text-xs text-muted-foreground">
                Linked entries follow future catalog nutrition and unit changes.
              </p>
            </div>
          ) : null}
          <EntryChangePreview result={review.result} />
          {review.result.canApply ? (
            <label
              htmlFor="approve-diary-preview"
              className="flex min-h-11 items-center gap-2 text-sm"
            >
              <Checkbox
                id="approve-diary-preview"
                checked={approvedFingerprint === review.result.fingerprint}
                disabled={busy}
                onCheckedChange={(checked) =>
                  setApprovedFingerprint(
                    checked ? review.result.fingerprint : undefined,
                  )
                }
              />
              I approve the changes shown in this preview.
            </label>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => {
              setReview(undefined);
              setApprovedFingerprint(undefined);
            }}
          >
            Back to entries
          </Button>
        </div>
      ) : (
        <fieldset disabled={busy} className="min-w-0 space-y-4">
          <section
            aria-label={relink ? "Opened entry" : "Entry to keep"}
            className="space-y-1"
          >
            <h3 className="m-0 text-xs font-semibold">
              {relink ? "Opened entry" : "Entry to keep"}
            </h3>
            <ReviewRowDetails row={anchor} />
          </section>
          {relink ? (
            <section aria-label="Catalog food" className="space-y-2">
              <div className="flex flex-wrap gap-1.5">
                {(["product", "ingredient"] as const).map((choice) => (
                  <Button
                    key={choice}
                    type="button"
                    size="xs"
                    variant={targetKind === choice ? "secondary" : "outline"}
                    aria-pressed={targetKind === choice}
                    disabled={busy}
                    onClick={() => {
                      if (choice !== targetKind) setAmounts({});
                      setTargetKind(choice);
                    }}
                  >
                    {SOURCE_LABELS[choice]}
                  </Button>
                ))}
              </div>
              {targetKind === "product" ? (
                <EntityReferencePicker
                  entity="product"
                  label="Product to link"
                  placeholder="Find a product"
                  value={product}
                  disabled={busy}
                  setValue={(item) => {
                    if (item?.id !== product?.id) setAmounts({});
                    setProduct(item);
                  }}
                />
              ) : (
                <EntityReferencePicker
                  entity="ingredient"
                  label="Ingredient to link"
                  placeholder="Find an ingredient"
                  value={ingredient}
                  disabled={busy}
                  setValue={(item) => {
                    if (item?.id !== ingredient?.id) setAmounts({});
                    setIngredient(item);
                  }}
                />
              )}
            </section>
          ) : null}
          <section className="space-y-2 border-t border-border pt-3">
            <h3 className="m-0 text-sm font-semibold">
              {relink ? "Matching history" : "Possible duplicates to remove"}
            </h3>
            {relink && !showHistory ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setShowHistory(true)}
              >
                Find matching entries
              </Button>
            ) : (
              <>
                <p className="m-0 text-xs text-muted-foreground">
                  {relink
                    ? `Manual entries for ${eater.name} from ${formatCalendarDay(range.from, "dateShort")} to ${formatCalendarDay(range.to, "dateShort")}. Select only entries for the same food.`
                    : "Select only rows that record the same serving. The opened entry is the one you’ll keep."}
                </p>
                {history.isError ? (
                  <div className="space-y-1">
                    <p role="alert" className="m-0 text-sm text-destructive">
                      Couldn’t load matching entries.
                    </p>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => void history.refetch()}
                    >
                      Retry
                    </Button>
                  </div>
                ) : null}
                {history.isPending ? (
                  <output className="text-xs text-muted-foreground">
                    Looking for matches…
                  </output>
                ) : null}
                {history.isSuccess && matches.size === 0 ? (
                  <p className="m-0 text-xs text-muted-foreground">
                    {history.hasNextPage
                      ? "No matches in the pages loaded so far."
                      : "No matching entries found."}
                  </p>
                ) : null}
                {matches.size > 0 ? (
                  <ul className="m-0 list-none divide-y divide-border p-0">
                    {[...matches.values()].map((row) => {
                      const checked = selected.some(({ id }) => id === row.id);
                      const slot = row.mealType
                        ? MEAL_TYPE_LABELS[row.mealType]
                        : "Meal";
                      return (
                        <li
                          key={row.id}
                          className="flex items-start gap-3 py-2"
                        >
                          <Checkbox
                            className="mt-0.5"
                            aria-label={`${relink ? "Link" : "Remove"} ${row.name}, ${formatCalendarDay(row.date, "dateShort")}, ${slot}, ${row.amount ? formatFoodAmount(row.amount) : "amount missing"}, ${row.calories}`}
                            checked={checked}
                            disabled={
                              busy ||
                              (!checked && selected.length >= selectionLimit)
                            }
                            onCheckedChange={(next) => toggleRow(row, next)}
                          />
                          <ReviewRowDetails row={row} />
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
                {selected.length >= selectionLimit ? (
                  <p className="m-0 text-xs text-muted-foreground">
                    Selection limit reached for this review.
                  </p>
                ) : null}
                {history.hasNextPage ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy || history.isFetching}
                    onClick={() => void history.fetchNextPage()}
                  >
                    {history.isFetchingNextPage
                      ? "Looking for matches…"
                      : "Look for more matches"}
                  </Button>
                ) : null}
              </>
            )}
          </section>
          {relink && target ? (
            <section className="space-y-2 border-t border-border pt-3">
              <h3 className="m-0 text-sm font-semibold">Amounts to link</h3>
              <p className="m-0 text-xs text-muted-foreground">
                Keep each recorded amount or enter a quantity and unit you can
                verify for the catalog food.
              </p>
              <ul className="m-0 list-none divide-y divide-border p-0">
                {affected.map((row) => {
                  const draft = amounts[row.id];
                  const label = row.amount
                    ? formatFoodAmount(row.amount)
                    : "Amount missing";
                  const edit = (next: AmountDraft | undefined) =>
                    setAmounts((current) => ({ ...current, [row.id]: next }));
                  return (
                    <li key={row.id} className="space-y-2 py-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="m-0 text-xs">
                          {formatCalendarDay(row.date, "dateShort")} · {label}
                        </p>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() =>
                            edit(draft ? undefined : { quantity: "", unit: "" })
                          }
                        >
                          {draft
                            ? "Use recorded amount"
                            : "Enter verified amount"}
                        </Button>
                      </div>
                      {draft ? (
                        <div className="grid grid-cols-2 gap-2">
                          <label
                            htmlFor={`quantity-${row.id}`}
                            className="space-y-1 text-xs"
                          >
                            <span>Quantity</span>
                            <NumberInput
                              id={`quantity-${row.id}`}
                              step="any"
                              inputMode="decimal"
                              value={
                                draft.quantity ? Number(draft.quantity) : null
                              }
                              onValueChange={(value) =>
                                edit({
                                  ...draft,
                                  quantity: value?.toString() ?? "",
                                })
                              }
                            />
                          </label>
                          <label
                            htmlFor={`unit-${row.id}`}
                            className="space-y-1 text-xs"
                          >
                            <span>Unit</span>
                            <Input
                              id={`unit-${row.id}`}
                              value={draft.unit}
                              onChange={(event) =>
                                edit({ ...draft, unit: event.target.value })
                              }
                            />
                          </label>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
              {invalidAmount ? (
                <p className="m-0 text-xs text-destructive">
                  Enter a positive quantity and a unit for each replacement
                  amount.
                </p>
              ) : null}
            </section>
          ) : null}
        </fieldset>
      )}
    </Overlay>
  );
}
