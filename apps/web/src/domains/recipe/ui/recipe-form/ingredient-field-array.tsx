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
import { DeleteIcon } from "~/ui/icons/delete.gen";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { SortIcon } from "~/ui/icons/sort.gen";
import { Button } from "~/ui/primitives/button";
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
  const {
    dialog,
    items,
    onSearchChange,
    isLoading,
    onCreateNew,
    onOpenChange,
    ...paging
  } = useEntityListSource("ingredient");
  return (
    <>
      {dialog}
      <PickerField
        store="item"
        entity="ingredient"
        form={form}
        name={`${path}.ingredient`}
        items={items}
        {...paging}
        onSearchChange={onSearchChange}
        isLoading={isLoading}
        onCreateNew={onCreateNew}
        onOpenChange={onOpenChange}
        // Keep the row's aliases in sync with the picked ingredient so the
        // Re-parse drift check doesn't false-positive on an alias match.
        onSelect={(item) =>
          form.setValue(`${path}.aliases`, item?.aliases ?? [])
        }
      />
    </>
  );
};

/**
 * The sub-recipe target picker for one row — same extraction reason as
 * {@link IngredientEntityPicker}.
 */
const RecipeEntityPicker: FC<{
  form: UseFormReturn<RecipeFormValues>;
  sectionIndex: number;
  ingredientIndex: number;
}> = ({ form, sectionIndex, ingredientIndex }) => {
  const path =
    `sections.${sectionIndex}.ingredients.${ingredientIndex}` as const;
  const { dialog, items, onSearchChange, isLoading, onOpenChange, ...paging } =
    useEntityListSource("recipe");
  return (
    <>
      {dialog}
      <PickerField
        store="item"
        entity="recipe"
        form={form}
        name={`${path}.recipe`}
        items={items}
        {...paging}
        onSearchChange={onSearchChange}
        isLoading={isLoading}
        onOpenChange={onOpenChange}
      />
    </>
  );
};

const OptionIngredientPicker: FC<{
  value: ComboboxItem | null;
  onSelect: (item: ComboboxItem | null) => void;
}> = ({ value, onSelect }) => {
  const {
    dialog,
    items,
    onSearchChange,
    isLoading,
    onCreateNew,
    onOpenChange,
    ...paging
  } = useEntityListSource("ingredient");
  return (
    <>
      {dialog}
      <Picker
        mode="search"
        entity="ingredient"
        items={items}
        {...paging}
        value={value}
        setValue={onSelect}
        onSearchChange={onSearchChange}
        isLoading={isLoading}
        onCreateNew={onCreateNew}
        onOpenChange={onOpenChange}
        placeholder="Alternative ingredient…"
      />
    </>
  );
};

const OptionRecipePicker: FC<{
  value: ComboboxItem | null;
  onSelect: (item: ComboboxItem | null) => void;
}> = ({ value, onSelect }) => {
  const { dialog, items, onSearchChange, isLoading, onOpenChange, ...paging } =
    useEntityListSource("recipe");
  return (
    <>
      {dialog}
      <Picker
        mode="search"
        entity="recipe"
        items={items}
        {...paging}
        value={value}
        setValue={onSelect}
        onSearchChange={onSearchChange}
        isLoading={isLoading}
        onOpenChange={onOpenChange}
        placeholder="Alternative sub-recipe…"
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
    <div className="mt-1.5 ml-4 space-y-1 border-l-2 border-border/70 pl-2.5">
      <div className="grid grid-cols-[auto_auto_minmax(0,1fr)_auto_auto] items-center gap-1.5">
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

        <div className="min-w-0">
          {option.type === "ingredient" ? (
            <OptionIngredientPicker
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
            <OptionRecipePicker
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
          title="Swap with primary option"
          onClick={onMakePrimary}
          className="h-7 px-1.5 text-2xs text-muted-foreground"
        >
          <SortIcon className="size-3" />
          Make primary
        </Button>

        <RemoveButton
          type="button"
          size="icon-sm"
          aria-label="Remove alternative option"
          onClick={onRemove}
        />
      </div>

      <div className="grid grid-cols-[4.5rem_4rem_minmax(0,1fr)] items-center gap-1.5 pl-5">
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
          className="min-w-0 border-transparent bg-transparent text-muted-foreground italic hover:border-border hover:bg-input/20"
          value={option.modifier ?? ""}
          onChange={(e) =>
            onChange({ ...option, modifier: e.target.value || null })
          }
        />
      </div>
    </div>
  );
};

/**
 * Ledger-style ingredient editor: one line per ingredient
 * ([qty][unit][name][⋮]), dashed rules between rows. Type switching, extra
 * amounts, alternative options, optional toggle, the entity link, and row moves
 * live in the ⋮ menu; Enter in the qty/unit of the last row appends the next one.
 */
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
    <div className="w-full">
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
            // Show the "to" input when a range is already entered, or the user
            // revealed it via the row menu. Otherwise the row stays qty/unit and
            // the grid drops the upper column.
            const showUpper =
              row.amounts[0]?.upperValue != null || revealedUpper.has(field.id);
            const showRetention =
              row.retainedFraction != null || revealedRetention.has(field.id);

            return (
              <div key={field.id} className="py-2">
                <div className="grid grid-cols-[4.5rem_3.5rem_4rem_minmax(0,1.6fr)_minmax(0,1fr)_auto] items-center gap-2">
                  <AmountInputs
                    form={form}
                    sectionIndex={sectionIndex}
                    ingredientIndex={ingredientIndex}
                    amountIndex={0}
                    showUpper={showUpper}
                    onEnter={isLast ? appendRow : undefined}
                  />

                  <div className="min-w-0">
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
                        className="min-w-0 border-transparent bg-transparent text-muted-foreground italic hover:border-border hover:bg-input/20"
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
                        Move up
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        disabled={ingredientIndex === fields.length - 1}
                        onClick={() =>
                          move(ingredientIndex, ingredientIndex + 1)
                        }
                      >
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
                        {row.optional ? "Mark as required" : "Mark as optional"}
                      </DropdownMenuItem>
                      {!showUpper && (
                        <DropdownMenuItem onClick={() => revealUpper(field.id)}>
                          Add upper amount (range)
                        </DropdownMenuItem>
                      )}
                      {!showRetention && (
                        <DropdownMenuItem
                          onClick={() => revealRetention(field.id)}
                        >
                          Set retained % (eaten share)
                        </DropdownMenuItem>
                      )}
                      {linked?.id && (
                        <DropdownMenuItem
                          onClick={() =>
                            window.open(
                              `/${row.type === "ingredient" ? "ingredients" : "recipes"}/${linked.id}`,
                              "_blank",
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

                {/* Extra amounts (e.g. "250 g / 1 cup") on follow-up lines. Alt
                    amounts are distinct unit representations, not ranges, so the
                    "to" input only appears if one was somehow already set. */}
                {row.amounts.slice(1).map((extra, extraIdx) => {
                  const extraShowUpper = extra.upperValue != null;
                  return (
                    <div
                      key={`${field.id}-amount-${extra.value}-${extra.upperValue ?? "point"}-${extra.unit}`}
                      className="mt-1 grid grid-cols-[4.5rem_3.5rem_4rem_minmax(0,1fr)_auto] items-center gap-2"
                    >
                      <AmountInputs
                        form={form}
                        sectionIndex={sectionIndex}
                        ingredientIndex={ingredientIndex}
                        amountIndex={extraIdx + 1}
                        showUpper={extraShowUpper}
                      />
                      <span className="font-mono text-2xs text-muted-foreground">
                        alt. amount
                      </span>
                      <RemoveButton
                        type="button"
                        size="icon-sm"
                        aria-label="Remove this amount"
                        onClick={() => {
                          const current = form.getValues(`${path}.amounts`);
                          form.setValue(
                            `${path}.amounts`,
                            current.filter((_, i) => i !== extraIdx + 1),
                            markDirty,
                          );
                        }}
                      />
                    </div>
                  );
                })}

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
                  <label className="mt-1 inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                    <input
                      type="checkbox"
                      checked={Boolean(row.optional)}
                      onChange={(e) =>
                        form.setValue(
                          `${path}.optional`,
                          e.target.checked,
                          markDirty,
                        )
                      }
                      className="size-3.5 cursor-pointer accent-primary"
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
                      const chosenHasAmounts =
                        normalizeAmounts(chosen.amounts ?? []).length > 0;
                      const primaryAmounts = current.amounts;
                      const nextPrimaryAmounts = chosenHasAmounts
                        ? (chosen.amounts ?? [{ value: null, unit: "" }])
                        : primaryAmounts;
                      const demotedOption: IngOptionDraft =
                        current.type === "ingredient"
                          ? {
                              type: "ingredient",
                              ingredientId: current.ingredient.id,
                              name: current.ingredient.name,
                              amounts: chosenHasAmounts
                                ? primaryAmounts
                                : undefined,
                              quantity: chosenHasAmounts
                                ? (current.quantity ?? null)
                                : null,
                              modifier: current.modifier ?? null,
                            }
                          : {
                              type: "recipe",
                              recipeId: current.recipe.id,
                              name: current.recipe.name,
                              amounts: chosenHasAmounts
                                ? primaryAmounts
                                : undefined,
                              quantity: chosenHasAmounts
                                ? (current.quantity ?? null)
                                : null,
                              modifier: current.modifier ?? null,
                            };
                      opts[optionIndex] = demotedOption;
                      const nextModifier =
                        chosen.modifier ?? current.modifier ?? null;
                      const nextPrimary: IngItem =
                        chosen.type === "ingredient"
                          ? {
                              ...current,
                              type: "ingredient",
                              ingredient: {
                                id: chosen.ingredientId,
                                name: chosen.name ?? "",
                              },
                              recipe: null,
                              aliases: undefined,
                              amounts: nextPrimaryAmounts,
                              quantity: chosenHasAmounts
                                ? (chosen.quantity ?? null)
                                : current.quantity,
                              modifier: nextModifier,
                              options: opts,
                            }
                          : {
                              ...current,
                              type: "recipe",
                              ingredient: null,
                              aliases: undefined,
                              recipe: {
                                id: chosen.recipeId,
                                name: chosen.name ?? "",
                              },
                              amounts: nextPrimaryAmounts,
                              quantity: chosenHasAmounts
                                ? (chosen.quantity ?? null)
                                : current.quantity,
                              modifier: nextModifier,
                              options: opts,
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
