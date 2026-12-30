import type { RecipeServingBounds } from "@cubby/schemas/recipe-shared";
import { Link } from "@tanstack/react-router";
import { useId, useMemo, useState } from "react";

import { formatRecipeBounds } from "~/entity/presentation/recipe-yield";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import type { CalculateTotalsResult } from "~/lib/recipe-costing";
import { getRecipeIngredientName } from "~/lib/recipe-graph";
import { roundTo } from "~/lib/round-to";
import { NumberInput } from "~/ui/forms/number-input";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { RemoveButton } from "~/ui/forms/remove-button";
import { MaximizeIcon } from "~/ui/icons/maximize.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Label } from "~/ui/primitives/label";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/ui/primitives/popover";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  resolveScaleFactor,
  scaleAmountList,
  type ScaleAnchor,
} from "./recipe-scaling";

const QUICK_FACTOR_OPTIONS = [
  { value: "0.5", label: "½×" },
  { value: "1", label: "1×" },
  { value: "2", label: "2×" },
  { value: "3", label: "3×" },
] as const;

type AnchorMode = ScaleAnchor["type"] | "servings";

const ANCHOR_OPTIONS: readonly (PickerOption & { value: AnchorMode })[] = [
  { value: "multiplier", label: "×" },
  { value: "servings", label: "Servings" },
  { value: "totalWeight", label: "Weight" },
  { value: "ingredient", label: "Ingredient" },
];

/**
 * An ingredient whose line couldn't reach grams, so the total-weight anchor
 * can't use it. Links to where the missing mapping is fixed: the product edit
 * form when the ingredient resolves to exactly one product, else the ingredient
 * hub (which lists its products).
 */
interface MissingWeightLink {
  ingredientShortcode: string;
  name: string;
  /** Single-product ingredient links straight to the product instead. */
  productShortcode: string | null;
}

type ScaleControlIngredient = Parameters<typeof getRecipeIngredientName>[0] & {
  readonly id: string;
  readonly amounts: readonly {
    readonly value: number;
    readonly unit: string;
  }[];
};

interface RecipeScaleControlProps {
  recipe: {
    readonly sections: readonly {
      readonly ingredients: readonly ScaleControlIngredient[];
    }[];
  };
  /** Costing rollup (for the totalWeight anchor); null while loading. */
  totals: CalculateTotalsResult | null;
  /** Ingredients blocking the total-weight anchor (no gram conversion). */
  missingWeightLinks: MissingWeightLink[];
  /** What the unscaled recipe serves; null or absent when it doesn't say. */
  servings?: RecipeServingBounds | null;
  /** Current resolved scale factor (1 = unscaled). */
  factor: number;
  onFactorChange: (factor: number) => void;
}

/**
 * Recipe scaling control: quick ×-chips plus a popover to anchor the scale on a
 * target total weight or a specific ingredient's amount. Presentational +
 * controlled — the parent owns `factor` (URL state) and re-derives the recipe.
 */
export function RecipeScaleControl({
  recipe,
  totals,
  missingWeightLinks,
  servings = null,
  factor,
  onFactorChange,
}: RecipeScaleControlProps) {
  const hydrated = useHydrated();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<AnchorMode>("multiplier");
  const [draft, setDraft] = useState<number | null>(null);
  const draftId = useId();
  const [ingredientRowId, setIngredientRowId] = useState<string>("");

  // Ingredient rows that carry a numeric primary amount — the candidates the
  // "an ingredient" anchor can pin the scale to.
  const ingredientRows = useMemo(
    () =>
      recipe.sections.flatMap((s) =>
        s.ingredients.flatMap((row) => {
          const amt = row.amounts[0];
          if (!amt || amt.value <= 0) return [];
          const [scaled] = scaleAmountList([amt], 2);
          if (scaled?.value === amt.value) return [];
          return [
            {
              id: row.id,
              name: getRecipeIngredientName(row),
              unit: amt.unit,
              value: amt.value,
            },
          ];
        }),
      ),
    [recipe.sections],
  );
  const ingredientOptions = useMemo(
    () =>
      ingredientRows.map((row) => ({
        value: row.id,
        label: `${row.name} (${row.value} ${row.unit})`,
      })),
    [ingredientRows],
  );

  const scaled = factor !== 1;
  // A range ("serves 4 to 6") has no one count to scale from.
  const exactServings =
    servings && servings.upper == null ? servings.lower : null;
  const anchorOptions = exactServings
    ? ANCHOR_OPTIONS
    : ANCHOR_OPTIONS.filter((option) => option.value !== "servings");
  const selectedRow = ingredientRows.find((r) => r.id === ingredientRowId);

  const hasWeight = (totals?.weight ?? 0) > 0;

  const applyAnchor = () => {
    const value = draft;
    if (value == null || value <= 0) return;

    let anchor: ScaleAnchor;
    switch (mode) {
      case "multiplier":
        anchor = { type: "multiplier", value };
        break;
      case "servings":
        if (!exactServings) return;
        anchor = { type: "multiplier", value: value / exactServings };
        break;
      case "totalWeight":
        if (!hasWeight) return;
        anchor = { type: "totalWeight", grams: value };
        break;
      case "ingredient":
        if (!selectedRow) return;
        anchor = { type: "ingredient", rowId: selectedRow.id, newValue: value };
        break;
    }
    onFactorChange(resolveScaleFactor(anchor, recipe, totals, factor));
    setOpen(false);
  };

  // Highlight the matching quick chip when the current factor is one of them;
  // otherwise nothing in the chip group is selected (it's a custom factor).
  const activeChip = QUICK_FACTOR_OPTIONS.find(
    (option) => option.value === String(factor),
  );

  return (
    <Row align="center" wrap gap="sm" className="max-sm:w-full">
      <span className="eyebrow">Scale</span>

      {/* Quick ×-chips */}
      <Picker
        mode="segmented"
        label="Scale recipe"
        options={QUICK_FACTOR_OPTIONS}
        value={activeChip?.value ?? null}
        onValueChange={(next) => {
          const chip = QUICK_FACTOR_OPTIONS.find(
            (option) => option.value === next,
          );
          if (chip) onFactorChange(Number(chip.value));
        }}
      />

      {/* Custom anchor popover */}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <Button
              variant="outline"
              size="sm"
              className="max-sm:min-h-11"
              disabled={!hydrated}
            >
              <MaximizeIcon className="mr-1 size-3" />
              {scaled ? `${roundTo(factor, 2)}×` : "Custom"}
            </Button>
          }
        />
        <PopoverContent className="w-[min(18rem,calc(100vw-2rem))] space-y-4">
          <Stack gap="sm">
            <Label className="eyebrow">Scale by</Label>
            <Picker
              mode="segmented"
              label="Scale anchor"
              className="w-full *:flex-1"
              options={anchorOptions}
              value={mode}
              onValueChange={(value) => {
                const next = ANCHOR_OPTIONS.find(
                  (option) => option.value === value,
                );
                if (next) {
                  setMode(next.value);
                  setDraft(null);
                }
              }}
            />
          </Stack>

          {mode === "ingredient" && (
            <Picker
              options={ingredientOptions}
              value={ingredientRowId}
              onValueChange={(value) => {
                const nextValue = value ?? "";
                setIngredientRowId(nextValue);
                const row = ingredientRows.find((r) => r.id === nextValue);
                if (row) setDraft(row.value);
                else setDraft(null);
              }}
              label="Ingredient to scale by"
              placeholder="Choose an ingredient…"
              compact
              clearable
            />
          )}

          <Row
            as="form"
            align="end"
            gap="sm"
            onSubmit={(e) => {
              e.preventDefault();
              applyAnchor();
            }}
          >
            <Stack gap="xs" className="flex-1">
              <Label
                htmlFor={draftId}
                className="text-2xs text-muted-foreground"
              >
                {mode === "multiplier" && "Multiplier"}
                {mode === "servings" && "Servings"}
                {mode === "totalWeight" && "Target total weight (g)"}
                {mode === "ingredient" &&
                  (selectedRow
                    ? `Target amount (${selectedRow.unit})`
                    : "Target amount")}
              </Label>
              <NumberInput
                id={draftId}
                step="any"
                min={0}
                value={draft}
                placeholder={
                  mode === "totalWeight"
                    ? totals?.weight
                      ? `now ${Math.round(totals.weight)}`
                      : "—"
                    : mode === "servings" && exactServings
                      ? `now ${roundTo(exactServings * factor, 2)}`
                      : undefined
                }
                onValueChange={setDraft}
                disabled={mode === "ingredient" && !selectedRow}
              />
            </Stack>
            <Button
              type="submit"
              size="sm"
              className="max-sm:min-h-11"
              disabled={mode === "totalWeight" && !hasWeight}
            >
              Apply
            </Button>
          </Row>

          {/* In weight mode, name the ingredients that can't reach grams so the
              user can fix them. Fires whenever there are offenders — a fully
              weightless recipe (no `totals.weight`) AND a partial one (the
              total silently excludes these lines, making weight-scaling
              inaccurate). Falls back to the passive line only when there's
              nothing to point at (e.g. still loading). */}
          {mode === "totalWeight" &&
            (missingWeightLinks.length > 0 ? (
              <Stack gap="xs" className="text-2xs text-muted-foreground">
                <p>
                  {totals?.weight
                    ? "These ingredients aren't in the weight total. Add a unit mapping for:"
                    : "No weight conversion yet. Add a unit mapping for:"}
                </p>
                <Stack as="ul" gap="xs">
                  {missingWeightLinks.map((link) => (
                    <li key={link.ingredientShortcode}>
                      <Link
                        to={
                          link.productShortcode
                            ? "/products/$shortcode"
                            : "/ingredients/$shortcode"
                        }
                        params={{
                          shortcode:
                            link.productShortcode ?? link.ingredientShortcode,
                        }}
                        className="text-primary underline-offset-2 hover:underline"
                        onClick={() => setOpen(false)}
                      >
                        {link.name}
                      </Link>
                    </li>
                  ))}
                </Stack>
              </Stack>
            ) : !totals?.weight ? (
              <Description size="2xs">
                No weight conversion yet — add a unit mapping to scale by
                weight.
              </Description>
            ) : null)}
        </PopoverContent>
      </Popover>

      {scaled && (
        <RemoveButton
          size="icon-sm"
          aria-label="Reset scale to 1×"
          onClick={() => onFactorChange(1)}
        />
      )}
      {servings ? (
        <span className="text-xs text-muted-foreground tabular-nums">
          {formatRecipeBounds(
            servings.lower * factor,
            servings.upper == null ? undefined : servings.upper * factor,
          )}{" "}
          servings
        </span>
      ) : null}
    </Row>
  );
}
