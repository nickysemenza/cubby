import { cn } from "cn";
import type { FC, KeyboardEvent } from "react";
import { useState } from "react";
import { Controller, type UseFormReturn, useFieldArray } from "react-hook-form";

import { PickerField } from "~/entity/forms/picker-field";
import { Picker } from "~/entity/picker/picker";
import { useEntityListSource } from "~/entity/picker/with-search-hook";
import type { ComboboxItem } from "~/ui/forms/combobox-types";
import { NumberInput } from "~/ui/forms/number-input";
import { QuantityInput } from "~/ui/forms/quantity-input";
import { RemoveButton } from "~/ui/forms/remove-button";
import { AddIcon } from "~/ui/icons/add.gen";
import { AdjustIcon } from "~/ui/icons/adjust.gen";
import { DeleteIcon } from "~/ui/icons/delete.gen";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { IncompleteIcon } from "~/ui/icons/incomplete.gen";
import { IngredientIcon } from "~/ui/icons/ingredient.gen";
import { MoveDownIcon } from "~/ui/icons/move-down.gen";
import { MoveUpIcon } from "~/ui/icons/move-up.gen";
import { NotStartedIcon } from "~/ui/icons/not-started.gen";
import { RecipeIcon } from "~/ui/icons/recipe.gen";
import { SortIcon } from "~/ui/icons/sort.gen";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "~/ui/primitives/dropdown-menu";
import { Input } from "~/ui/primitives/input";
import { MoreMenuTrigger } from "~/ui/surfaces/more-menu-trigger";
import { Row } from "~/ui/surfaces/row";

import { IngredientReparse } from "./ingredient-reparse";
import { normalizeAmounts } from "./recipe-form-utils";
import type { IngItem, IngOptionDraft, RecipeFormValues } from "./types";

interface IngredientFieldArrayProps {
  form: UseFormReturn<RecipeFormValues>;
  sectionIndex: number;
}
const markDirty = { shouldDirty: true };

const newRow = (type: IngItem["type"]): IngItem =>
  type === "ingredient"
    ? {
        type: "ingredient",
        ingredient: { id: "", name: "" },
        recipe: null,
        amounts: [{ value: null, unit: "" }],
      }
    : {
        type: "recipe",
        ingredient: null,
        recipe: { id: "", name: "" },
        amounts: [{ value: null, unit: "" }],
      };

/** Bare qty/unit inputs for one amount — no labels, ledger-row density. The
 * optional "to" (upper-bound) input renders only when `showUpper` is set, so the
 * common single-amount case stays a clean qty/unit pair; the caller reveals it
 * via the row menu (or when a range was already entered). */
const AmountInputs: FC<{
  form: UseFormReturn<RecipeFormValues>;
  sectionIndex: number;
  ingredientIndex: number;
  amountIndex: number;
  showUpper: boolean;
  onEnter?: () => void;
}> = ({
  form,
  sectionIndex,
  ingredientIndex,
  amountIndex,
  showUpper,
  onEnter,
}) => {
  const base =
    `sections.${sectionIndex}.ingredients.${ingredientIndex}.amounts.${amountIndex}` as const;

  const handleEnter = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && onEnter) {
      e.preventDefault();
      onEnter();
    }
  };

  return (
    <>
      <Controller
        control={form.control}
        name={`${base}.value`}
        render={({ field }) => (
          <QuantityInput
            value={field.value ?? null}
            onChange={field.onChange}
            onEnter={onEnter}
            aria-label="Amount"
            placeholder="qty"
            // Span the (empty) upper column when there's no range so unit/name
            // stay aligned across ranged and non-ranged rows — the qty just
            // widens instead of leaving a gap.
            className={cn(!showUpper && "col-span-2")}
          />
        )}
      />
      {showUpper && (
        <Controller
          control={form.control}
          name={`${base}.upperValue`}
          render={({ field }) => (
            <QuantityInput
              value={field.value ?? null}
              onChange={field.onChange}
              onEnter={onEnter}
              aria-label="Upper amount"
              placeholder="to"
              className="text-muted-foreground"
            />
          )}
        />
      )}
      <Controller
        control={form.control}
        name={`${base}.unit`}
        render={({ field }) => (
          <Input
            aria-label="Unit"
            placeholder="unit"
            className="font-mono"
            value={field.value ?? ""}
            onChange={(e) => field.onChange(e.target.value)}
            onKeyDown={handleEnter}
          />
        )}
      />
    </>
  );
};

/**
 * The ingredient-target picker for one row, extracted so `useEntityListSource`
 * (a hook) is called once per row's own component instance rather than
 * inside the rows' `.map()`.
 */
const IngredientEntityPicker: FC<{
  form: UseFormReturn<RecipeFormValues>;
  sectionIndex: number;
  ingredientIndex: number;
}> = ({ form, sectionIndex, ingredientIndex }) => {
  const path =
    `sections.${sectionIndex}.ingredients.${ingredientIndex}` as const;
  const { dialog, ...source } = useEntityListSource("ingredient");
  return (
    <>
      {dialog}
      <PickerField
        store="item"
        entity="ingredient"
        form={form}
        name={`${path}.ingredient`}
        {...source}
        // Keep the row's aliases in sync with the picked ingredient so the
        // Re-parse drift check doesn't false-positive on an alias match.
        onSelect={(item) =>
          form.setValue(`${path}.aliases`, item?.aliases ?? [])
        }
      />
    </>
  );
};

const RecipeEntityPicker: FC<{
  form: UseFormReturn<RecipeFormValues>;
  sectionIndex: number;
  ingredientIndex: number;
}> = ({ form, sectionIndex, ingredientIndex }) => {
  const path =
    `sections.${sectionIndex}.ingredients.${ingredientIndex}` as const;
  const {
    dialog,
    onCreateNew: _onCreateNew,
    ...source
  } = useEntityListSource("recipe");
  return (
    <>
      {dialog}
      <PickerField
        store="item"
        entity="recipe"
        form={form}
        name={`${path}.recipe`}
        {...source}
      />
    </>
  );
};

const OptionEntityPicker: FC<{
  entity: "ingredient" | "recipe";
  value: ComboboxItem | null;
  onSelect: (item: ComboboxItem | null) => void;
}> = ({ entity, value, onSelect }) => {
  const { dialog, onCreateNew, ...source } = useEntityListSource(entity);
  return (
    <>
      {dialog}
      <Picker
        {...source}
        mode="search"
        entity={entity}
        value={value}
        setValue={onSelect}
        onCreateNew={entity === "ingredient" ? onCreateNew : undefined}
        placeholder={
          entity === "ingredient"
            ? "Alternative ingredient…"
            : "Alternative sub-recipe…"
        }
      />
    </>
  );
};

const IngredientOptionRow: FC<{
  option: IngOptionDraft;
  onChange: (next: IngOptionDraft) => void;
  onMakePrimary: () => void;
  onRemove: () => void;
}> = ({ option, onChange, onMakePrimary, onRemove }) => {
  const selectedItem: ComboboxItem | null =
    option.type === "ingredient"
      ? option.ingredientId
        ? { id: option.ingredientId, name: option.name ?? option.ingredientId }
        : null
      : option.recipeId
        ? { id: option.recipeId, name: option.name ?? option.recipeId }
        : null;

  const firstAmount = option.amounts?.[0] ?? { value: null, unit: "" };

  const updateAmount = (patch: {
    value?: number | null;
    unit?: string | null;
  }) => {
    const merged = { ...firstAmount, ...patch };
    const rest = option.amounts?.slice(1) ?? [];
    onChange({
      ...option,
      amounts: [merged, ...rest],
    });
  };

  return (
    <div className="mt-1.5 ml-2 space-y-1 border-l-2 border-border/70 pl-2 @sm:ml-4 @sm:pl-2.5">
      <div className="flex flex-wrap items-center gap-1.5 @lg:grid @lg:grid-cols-[auto_auto_minmax(0,1fr)_auto_auto]">
        <span className="font-mono text-2xs text-muted-foreground">or</span>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="h-6 px-1.5 font-mono text-2xs text-muted-foreground"
          title={
            option.type === "ingredient"
              ? "Switch option to sub-recipe"
              : "Switch option to ingredient"
          }
          onClick={() =>
            onChange(
              option.type === "ingredient"
                ? {
                    type: "recipe",
                    recipeId: "",
                    name: "",
                    amounts: option.amounts,
                    modifier: option.modifier ?? null,
                  }
                : {
                    type: "ingredient",
                    ingredientId: "",
                    name: "",
                    amounts: option.amounts,
                    modifier: option.modifier ?? null,
                  },
            )
          }
        >
          {option.type === "ingredient" ? "Ing" : "Recipe"}
        </Button>

        <div className="min-w-0 flex-1 basis-36 @lg:basis-auto">
          {option.type === "ingredient" ? (
            <OptionEntityPicker
              entity="ingredient"
              value={selectedItem}
              onSelect={(item) =>
                onChange({
                  ...option,
                  ingredientId: item?.id ?? "",
                  name: item?.name ?? "",
                })
              }
            />
          ) : (
            <OptionEntityPicker
              entity="recipe"
              value={selectedItem}
              onSelect={(item) =>
                onChange({
                  ...option,
                  recipeId: item?.id ?? "",
                  name: item?.name ?? "",
                })
              }
            />
          )}
        </div>

        <Button
          type="button"
          variant="ghost"
          size="xs"
          disabled={!selectedItem}
          aria-label="Make primary"
          title="Swap with primary option"
          onClick={onMakePrimary}
          className="h-7 px-1.5 text-2xs text-muted-foreground"
        >
          <SortIcon className="size-3" aria-hidden />
          <span className="hidden @sm:inline">Make primary</span>
        </Button>

        <RemoveButton
          type="button"
          size="icon-sm"
          aria-label="Remove alternative option"
          onClick={onRemove}
        />
      </div>

      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-center gap-1.5 pl-2 @sm:grid-cols-[4.5rem_4rem_minmax(0,1fr)] @sm:pl-5">
        <QuantityInput
          value={firstAmount.value ?? null}
          onChange={(val) => updateAmount({ value: val })}
          aria-label="Option amount"
          placeholder="same qty"
        />
        <Input
          aria-label="Option unit"
          placeholder="unit"
          className="font-mono"
          value={firstAmount.unit ?? ""}
          onChange={(e) => updateAmount({ unit: e.target.value })}
        />
        <Input
          aria-label="Option modifier"
          placeholder="note (optional)"
          className="col-span-full min-w-0 border-transparent bg-transparent text-muted-foreground italic hover:border-border hover:bg-input/20 @sm:col-span-1"
          value={option.modifier ?? ""}
          onChange={(e) =>
            onChange({ ...option, modifier: e.target.value || null })
          }
        />
      </div>
    </div>
  );
};

export function ExtraAmountInputs({
  form,
  sectionIndex,
  ingredientIndex,
  amounts,
}: {
  form: UseFormReturn<RecipeFormValues>;
  sectionIndex: number;
  ingredientIndex: number;
  amounts: IngItem["amounts"];
}) {
  const { fields, remove } = useFieldArray({
    control: form.control,
    name: `sections.${sectionIndex}.ingredients.${ingredientIndex}.amounts`,
  });
  return fields.slice(1).map((field, extraIndex) => {
    const amountIndex = extraIndex + 1;
    return (
      <div
        key={field.id}
        className="mt-1 grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-2 @lg:grid-cols-[4.5rem_3.5rem_4rem_minmax(0,1fr)_auto]"
      >
        <AmountInputs
          form={form}
          sectionIndex={sectionIndex}
          ingredientIndex={ingredientIndex}
          amountIndex={amountIndex}
          showUpper={amounts[amountIndex]?.upperValue != null}
        />
        <span className="col-span-3 font-mono text-2xs text-muted-foreground @lg:col-span-1">
          alt. amount
        </span>
        <RemoveButton
          type="button"
          size="icon-sm"
          aria-label="Remove this amount"
          onClick={() => remove(amountIndex)}
        />
      </div>
    );
  });
}

export const IngredientFieldArray: FC<IngredientFieldArrayProps> = ({
  form,
  sectionIndex,
}) => {
  const { fields, append, insert, remove, move, update } = useFieldArray({
    control: form.control,
    name: `sections.${sectionIndex}.ingredients`,
  });

  // Rows whose "to" (upper-bound) or retained-% inputs the user revealed this
  // session, keyed by the stable field id. A row also shows them whenever a
  // value is already set.
  const [revealedUpper, setRevealedUpper] = useState<Set<string>>(new Set());
  const revealUpper = (id: string) =>
    setRevealedUpper((prev) => new Set(prev).add(id));
  const [revealedRetention, setRevealedRetention] = useState<Set<string>>(
    new Set(),
  );
  const revealRetention = (id: string) =>
    setRevealedRetention((prev) => new Set(prev).add(id));

  const appendRow = () => append(newRow("ingredient"));

  return (
    <div className="@container w-full">
      {fields.length === 0 ? (
        <div className="py-1 text-sm text-muted-foreground italic">
          No ingredients yet — add the first row below.
        </div>
      ) : (
        <div className="divide-y divide-dashed divide-border">
          {fields.map((field, ingredientIndex) => {
            const path =
              `sections.${sectionIndex}.ingredients.${ingredientIndex}` as const;
            const row = form.watch(path);
            const isLast = ingredientIndex === fields.length - 1;
            const linked =
              row.type === "ingredient" ? row.ingredient : row.recipe;
            // Show the range end once entered or explicitly revealed.
            const showUpper =
              row.amounts[0]?.upperValue != null || revealedUpper.has(field.id);
            const showRetention =
              row.retainedFraction != null || revealedRetention.has(field.id);

            return (
              <div key={field.id} className="py-2">
                <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-2 @lg:grid-cols-[4.5rem_3.5rem_4rem_minmax(0,1.6fr)_minmax(0,1fr)_auto]">
                  <AmountInputs
                    form={form}
                    sectionIndex={sectionIndex}
                    ingredientIndex={ingredientIndex}
                    amountIndex={0}
                    showUpper={showUpper}
                    onEnter={isLast ? appendRow : undefined}
                  />

                  <div className="col-span-full min-w-0 @lg:col-span-1">
                    {row.type === "ingredient" ? (
                      <IngredientEntityPicker
                        form={form}
                        sectionIndex={sectionIndex}
                        ingredientIndex={ingredientIndex}
                      />
                    ) : (
                      <RecipeEntityPicker
                        form={form}
                        sectionIndex={sectionIndex}
                        ingredientIndex={ingredientIndex}
                      />
                    )}
                  </div>

                  {/* Modifier / prep note (e.g. "for frying", "finely chopped").
                      Purpose phrases here drive the usage classifier: "for
                      frying", "to taste", "for the pan", "for garnish", "for
                      dusting" make the totals estimate the row's consumed
                      amount instead of reading it off the line. */}
                  <Controller
                    control={form.control}
                    name={`${path}.modifier`}
                    render={({ field }) => (
                      <Input
                        aria-label="Modifier"
                        placeholder="note, e.g. for frying"
                        // Ghost styling: a secondary annotation, not a competing
                        // boxed input — transparent until hovered/focused so it
                        // doesn't read as colliding with the ingredient combobox.
                        className="col-span-3 min-w-0 border-transparent bg-transparent text-muted-foreground italic hover:border-border hover:bg-input/20 @lg:col-span-1"
                        value={field.value ?? ""}
                        onChange={(e) => field.onChange(e.target.value || null)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && isLast) {
                            e.preventDefault();
                            appendRow();
                          }
                        }}
                      />
                    )}
                  />

                  <DropdownMenu>
                    <MoreMenuTrigger
                      type="button"
                      size="icon-sm"
                      aria-label={`Ingredient ${ingredientIndex + 1} options`}
                    />
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem
                        disabled={ingredientIndex === 0}
                        onClick={() =>
                          move(ingredientIndex, ingredientIndex - 1)
                        }
                      >
                        <MoveUpIcon aria-hidden />
                        Move up
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        disabled={ingredientIndex === fields.length - 1}
                        onClick={() =>
                          move(ingredientIndex, ingredientIndex + 1)
                        }
                      >
                        <MoveDownIcon aria-hidden />
                        Move down
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        onClick={() => {
                          const current = form.getValues(path);
                          update(
                            ingredientIndex,
                            current.type === "ingredient"
                              ? {
                                  ...current,
                                  type: "recipe",
                                  recipe: { id: "", name: "" },
                                  ingredient: null,
                                  aliases: undefined,
                                }
                              : {
                                  ...current,
                                  type: "ingredient",
                                  ingredient: { id: "", name: "" },
                                  recipe: null,
                                  aliases: undefined,
                                },
                          );
                        }}
                      >
                        {row.type === "ingredient" ? (
                          <RecipeIcon aria-hidden />
                        ) : (
                          <IngredientIcon aria-hidden />
                        )}
                        {row.type === "ingredient"
                          ? "Switch to sub-recipe"
                          : "Switch to ingredient"}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onClick={() => {
                          const current = form.getValues(path);
                          form.setValue(
                            `${path}.amounts`,
                            [...current.amounts, { value: 1, unit: "" }],
                            markDirty,
                          );
                        }}
                      >
                        <AddIcon aria-hidden />
                        Add second amount
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onClick={() => {
                          const current = form.getValues(path);
                          form.setValue(
                            `${path}.options`,
                            [
                              ...(current.options ?? []),
                              {
                                type: "ingredient",
                                ingredientId: "",
                                name: "",
                                amounts: [{ value: null, unit: "" }],
                                modifier: null,
                              },
                            ],
                            markDirty,
                          );
                        }}
                      >
                        <AddIcon aria-hidden />
                        Add alternative option
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onClick={() => {
                          const current = form.getValues(path);
                          form.setValue(
                            `${path}.optional`,
                            !current.optional,
                            markDirty,
                          );
                        }}
                      >
                        {row.optional ? (
                          <IncompleteIcon aria-hidden />
                        ) : (
                          <NotStartedIcon aria-hidden />
                        )}
                        {row.optional ? "Mark as required" : "Mark as optional"}
                      </DropdownMenuItem>
                      {!showUpper && (
                        <DropdownMenuItem onClick={() => revealUpper(field.id)}>
                          <AddIcon aria-hidden />
                          Add upper amount (range)
                        </DropdownMenuItem>
                      )}
                      {!showRetention && (
                        <DropdownMenuItem
                          onClick={() => revealRetention(field.id)}
                        >
                          <AdjustIcon aria-hidden />
                          Set retained % (eaten share)
                        </DropdownMenuItem>
                      )}
                      {linked?.id && (
                        <DropdownMenuItem
                          onClick={() =>
                            window.open(
                              `/${row.type === "ingredient" ? "ingredients" : "recipes"}/${linked.id}`,
                              "_blank",
                              "noopener,noreferrer",
                            )
                          }
                        >
                          <ExternalLinkIcon />
                          Open{" "}
                          {row.type === "ingredient" ? "ingredient" : "recipe"}
                        </DropdownMenuItem>
                      )}
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        variant="destructive"
                        onClick={() => remove(ingredientIndex)}
                      >
                        <DeleteIcon />
                        Delete row
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>

                <ExtraAmountInputs
                  key={`${field.id}:${path}`}
                  form={form}
                  sectionIndex={sectionIndex}
                  ingredientIndex={ingredientIndex}
                  amounts={row.amounts}
                />

                {showRetention && (
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <label
                      htmlFor={`retained-pct-${field.id}`}
                      className="inline-flex items-center gap-1.5"
                    >
                      <span>Retained</span>
                    </label>
                    <NumberInput
                      id={`retained-pct-${field.id}`}
                      size="xs"
                      min={1}
                      max={100}
                      step={1}
                      endAdornment="%"
                      aria-label="Retained percent (eaten share)"
                      placeholder="60"
                      className="w-20"
                      value={
                        row.retainedFraction != null
                          ? Math.round(row.retainedFraction * 1000) / 10
                          : null
                      }
                      onValueChange={(pct) => {
                        if (pct == null) {
                          form.setValue(
                            `${path}.retainedFraction`,
                            null,
                            markDirty,
                          );
                          return;
                        }
                        if (Number.isFinite(pct) && pct > 0 && pct <= 100) {
                          form.setValue(
                            `${path}.retainedFraction`,
                            Math.round(pct * 100) / 10000,
                            markDirty,
                          );
                        }
                      }}
                    />
                    <span>eaten (shopping &amp; cost stay 100%)</span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => {
                        form.setValue(
                          `${path}.retainedFraction`,
                          null,
                          markDirty,
                        );
                        setRevealedRetention((prev) => {
                          const next = new Set(prev);
                          next.delete(field.id);
                          return next;
                        });
                      }}
                    >
                      Clear
                    </Button>
                  </div>
                )}

                {row.optional && (
                  <label
                    htmlFor={`${field.id}-optional`}
                    className="mt-1 inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground"
                  >
                    <Checkbox
                      id={`${field.id}-optional`}
                      checked
                      onCheckedChange={(checked) =>
                        form.setValue(
                          `${path}.optional`,
                          Boolean(checked),
                          markDirty,
                        )
                      }
                    />
                    Optional ingredient
                  </label>
                )}

                {(row.options ?? []).map((opt, optionIndex) => (
                  <IngredientOptionRow
                    key={opt.id ?? `${field.id}-opt-${optionIndex}`}
                    option={opt}
                    onChange={(nextOpt) => {
                      const currentOpts = [
                        ...(form.getValues(`${path}.options`) ?? []),
                      ];
                      currentOpts[optionIndex] = nextOpt;
                      form.setValue(`${path}.options`, currentOpts, markDirty);
                    }}
                    onMakePrimary={() => {
                      const current = form.getValues(path);
                      const opts = [...(current.options ?? [])];
                      const chosen = opts[optionIndex];
                      if (!chosen) return;
                      const chosenAmounts = chosen.amounts ?? [];
                      const chosenHasAmounts =
                        normalizeAmounts(chosenAmounts).length > 0;
                      const primaryAmounts = current.amounts;
                      const nextPrimaryAmounts = chosenHasAmounts
                        ? chosenAmounts
                        : primaryAmounts;
                      const demoted = {
                        amounts: chosenHasAmounts ? primaryAmounts : undefined,
                        quantity: chosenHasAmounts
                          ? (current.quantity ?? null)
                          : null,
                        modifier: current.modifier ?? null,
                      };
                      opts[optionIndex] =
                        current.type === "ingredient"
                          ? {
                              ...demoted,
                              type: "ingredient",
                              ingredientId: current.ingredient.id,
                              name: current.ingredient.name,
                            }
                          : {
                              ...demoted,
                              type: "recipe",
                              recipeId: current.recipe.id,
                              name: current.recipe.name,
                            };
                      const promoted = {
                        rawLine: current.rawLine,
                        optional: current.optional,
                        itemsRelation: current.itemsRelation,
                        aliases: undefined,
                        id: undefined,
                        form: null,
                        densityQualifier: null,
                        parseQuality: null,
                        usage: null,
                        retainedFraction: null,
                        parserVersion: null,
                        amounts: nextPrimaryAmounts,
                        quantity: chosenHasAmounts
                          ? (chosen.quantity ?? null)
                          : (current.quantity ?? null),
                        modifier: chosen.modifier ?? current.modifier ?? null,
                        options: opts,
                      };
                      const nextPrimary: IngItem =
                        chosen.type === "ingredient"
                          ? {
                              ...promoted,
                              type: "ingredient",
                              ingredient: {
                                id: chosen.ingredientId,
                                name: chosen.name ?? "",
                              },
                              recipe: null,
                            }
                          : {
                              ...promoted,
                              type: "recipe",
                              ingredient: null,
                              recipe: {
                                id: chosen.recipeId,
                                name: chosen.name ?? "",
                              },
                            };
                      update(ingredientIndex, nextPrimary);
                    }}
                    onRemove={() => {
                      const currentOpts =
                        form.getValues(`${path}.options`) ?? [];
                      form.setValue(
                        `${path}.options`,
                        currentOpts.filter((_, i) => i !== optionIndex),
                        markDirty,
                      );
                    }}
                  />
                ))}

                <IngredientReparse
                  form={form}
                  sectionIndex={sectionIndex}
                  ingredientIndex={ingredientIndex}
                  onApply={(updated) => update(ingredientIndex, updated)}
                  onSplit={([first, ...rest]) => {
                    update(ingredientIndex, first);
                    insert(ingredientIndex + 1, rest);
                  }}
                />
              </div>
            );
          })}
        </div>
      )}

      <Row gap="sm" className="mt-2">
        <Button type="button" variant="outline" size="sm" onClick={appendRow}>
          <AddIcon className="mr-2 size-3.5" />
          Ingredient
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => append(newRow("recipe"))}
        >
          <AddIcon className="mr-2 size-3.5" />
          Sub-recipe
        </Button>
      </Row>
    </div>
  );
};
