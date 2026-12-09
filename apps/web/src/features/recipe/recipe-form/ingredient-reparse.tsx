import type { Amount } from "@cubby/schemas/codec";
import { ArrowClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowClockwise";
import { ArrowsSplitIcon } from "@phosphor-icons/react/dist/csr/ArrowsSplit";
import { useMemo, useState } from "react";
import type { UseFormReturn } from "react-hook-form";
import { toast } from "sonner";

import {
  computeParseDrift,
  hasDrift,
  trackedItemName,
} from "~/lib/parse-drift";
import { wasm } from "~/lib/wasm";
import { Button } from "~/ui/primitives/button";
import { showErrorToast } from "~/ui/primitives/error-details";
import { formatAmounts } from "~/ui/primitives/format-amount";

import { DriftIndicator } from "../parse-drift-indicator";
import {
  ingredientNameKey,
  useResolveIngredientNames,
} from "../use-resolve-ingredient-names";
import {
  alternateIngredientNames,
  compoundSplitItems,
  parsedIngredientToFormItem,
  primaryIngredientName,
} from "./ingredient-line-utils";
import type { IngItem, RecipeFormValues } from "./types";

/**
 * Per-row provenance + "re-parse this line" action in the recipe editor. Shows the
 * original import line (read-only), and when re-parsing it with the *current* parser
 * would change the row on any axis (name, amounts, or modifier), shows the per-axis
 * diff and a button to apply that fresh parse to the form row. An amount-less
 * compound line ("Salt and pepper") also offers Split: one row per item, the first
 * keeping this row's id. The user still saves the form to persist (the section's
 * complete array goes through `handleSectionUpdates`); this only restages rows.
 */
export function IngredientReparse({
  form,
  sectionIndex,
  ingredientIndex,
  onApply,
  onSplit,
}: {
  form: UseFormReturn<RecipeFormValues>;
  sectionIndex: number;
  ingredientIndex: number;
  // Replace the whole row via the parent field array's `update`, so the nested
  // amounts field array re-mounts with the fresh values (setValue on a field-array
  // path doesn't re-sync useFieldArray).
  onApply: (row: IngItem) => void;
  // Replace this row with the first child and insert the rest after it.
  onSplit: (rows: readonly [IngItem, ...IngItem[]]) => void;
}) {
  const { resolveNames } = useResolveIngredientNames();
  const [applying, setApplying] = useState(false);

  const rawLine = form.watch(
    `sections.${sectionIndex}.ingredients.${ingredientIndex}.rawLine`,
  );
  const type = form.watch(
    `sections.${sectionIndex}.ingredients.${ingredientIndex}.type`,
  );
  const currentName = form.watch(
    `sections.${sectionIndex}.ingredients.${ingredientIndex}.ingredient.name`,
  );
  const aliases = form.watch(
    `sections.${sectionIndex}.ingredients.${ingredientIndex}.aliases`,
  );
  const amounts = form.watch(
    `sections.${sectionIndex}.ingredients.${ingredientIndex}.amounts`,
  );
  const modifier = form.watch(
    `sections.${sectionIndex}.ingredients.${ingredientIndex}.modifier`,
  );
  const sectionRawLines = form
    .watch(`sections.${sectionIndex}.ingredients`)
    .map((row) => row.rawLine);

  const fresh = useMemo(
    () =>
      type === "ingredient" && rawLine ? wasm.parse_ingredient(rawLine) : null,
    [type, rawLine],
  );

  // Only plain ingredient rows that carry an original line can be re-parsed.
  if (!fresh || !rawLine) return null;
  const knownNames = [currentName ?? "", ...(aliases ?? [])];
  const freshName = trackedItemName(fresh, knownNames);
  // Project the draft amounts to the persisted Amount shape (drop half-typed
  // rows), matching exactly what the apply/import path stores — including the
  // range upper bound so a ranged row doesn't read as perpetual drift.
  const persistedAmounts: Amount[] = (amounts ?? []).flatMap((a) => {
    if (a.value == null || !a.unit?.trim()) return [];
    const amount: Amount = { value: a.value, unit: a.unit };
    if (a.upperValue != null) amount.upperValue = a.upperValue;
    return [amount];
  });
  // Real drift only if the parse differs from what the row holds. The known-names set
  // (current name + aliases) keeps an alias hit from reading as a false positive.
  const drift = computeParseDrift(
    {
      knownNames,
      amounts: persistedAmounts,
      modifier: modifier ?? null,
    },
    {
      name: freshName,
      amounts: fresh.effective_amounts,
      modifier: fresh.modifier,
    },
  );
  const drifted = hasDrift(drift);
  // Split children share the line's `rawLine`, so a sibling carrying the same
  // line means this one was already split.
  const splitItems =
    persistedAmounts.length === 0 &&
    sectionRawLines.filter((line) => line === rawLine).length === 1
      ? compoundSplitItems({ raw: rawLine, parsed: fresh })
      : [];

  const apply = async () => {
    setApplying(true);
    try {
      // Server-side find-or-create, so the row points at a real ingredient id.
      // Not a cached getByName + create: that lookup can report "missing" for a
      // name the import path created moments ago, and the create then fails on
      // the lower(name) unique index.
      const alternateNames = alternateIngredientNames(fresh);
      const matches = await resolveNames([freshName, ...alternateNames]);
      const resolved = matches.get(ingredientNameKey(freshName));
      if (!resolved) {
        throw new Error(`Failed to resolve ingredient: ${freshName}`);
      }
      const options = alternateNames
        .map((altName) => matches.get(ingredientNameKey(altName)))
        .filter((altMatch): altMatch is NonNullable<typeof altMatch> =>
          Boolean(altMatch),
        )
        .map((altMatch) => ({
          type: "ingredient" as const,
          ingredientId: altMatch.id,
          name: altMatch.name,
        }));

      const current = form.getValues(
        `sections.${sectionIndex}.ingredients.${ingredientIndex}`,
      );
      const reparsed = parsedIngredientToFormItem(
        { raw: rawLine, parsed: fresh },
        resolved,
        options,
      );
      // Replace the whole row so the nested amounts field array re-mounts.
      onApply({
        ...reparsed,
        id: current.id,
      });
      toast.success(`Updated to "${resolved.name}"`);
    } catch (error) {
      showErrorToast(error, "Re-parse failed");
    } finally {
      setApplying(false);
    }
  };

  const split = async () => {
    setApplying(true);
    try {
      const names = splitItems.map((item) =>
        primaryIngredientName(item.parsed),
      );
      const matches = await resolveNames(names);
      const rows = splitItems.map((item, index) => {
        const resolved = matches.get(ingredientNameKey(names[index]!));
        if (!resolved) {
          throw new Error(`Failed to resolve ingredient: ${names[index]}`);
        }
        return parsedIngredientToFormItem(item, resolved);
      });
      const current = form.getValues(
        `sections.${sectionIndex}.ingredients.${ingredientIndex}`,
      );
      const [first, ...rest] = rows;
      if (!first) return;
      // The existing row becomes the first child, so its id (and anything that
      // points at it) carries over; the rest are new rows.
      onSplit([{ ...first, id: current.id }, ...rest]);
      toast.success(`Split into ${rows.length} ingredients`);
    } catch (error) {
      showErrorToast(error, "Split failed");
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="mt-1 flex flex-col gap-y-1 pl-6">
      <span
        className="truncate text-xs text-muted-foreground italic"
        title={rawLine}
      >
        from: {rawLine}
      </span>
      {/* Re-parsing a compound row would keep only one item; Split replaces it. */}
      {drifted && splitItems.length < 2 && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          {drift.name !== null && (
            <DriftIndicator
              axis="name"
              before={currentName ?? ""}
              after={drift.name}
            />
          )}
          {drift.amounts !== null && (
            <DriftIndicator
              axis="amount"
              before={formatAmounts(persistedAmounts)}
              after={formatAmounts(drift.amounts)}
            />
          )}
          {drift.modifier !== null && (
            <DriftIndicator
              axis="modifier"
              before={modifier ?? ""}
              after={drift.modifier}
              className="max-w-[20rem]"
            />
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-5 shrink-0 gap-1 px-1 text-xs"
            disabled={applying}
            onClick={apply}
            title="Re-parse this line with the current parser and apply"
          >
            <ArrowClockwiseIcon className="size-3" />
            Re-parse
          </Button>
        </div>
      )}
      {splitItems.length > 1 && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          <span className="text-muted-foreground">
            {splitItems.length} ingredients on one line
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-5 shrink-0 gap-1 px-1 text-xs"
            disabled={applying}
            onClick={split}
            title={`Split into ${splitItems
              .map((item) => primaryIngredientName(item.parsed))
              .join(", ")}`}
          >
            <ArrowsSplitIcon className="size-3" />
            Split
          </Button>
        </div>
      )}
    </div>
  );
}
