import {
  hasKnownEstimate,
  type NutritionEstimate,
  type MeasureEstimate,
  type StoredNutritionTotals,
} from "@cubby/schemas/nutrition";
import { EyeIcon } from "@phosphor-icons/react/dist/csr/Eye";
import { EyeSlashIcon } from "@phosphor-icons/react/dist/csr/EyeSlash";
import { cn } from "cn";
import { sumBy } from "es-toolkit";
import { useMemo, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { MarkdownText } from "~/entity/prose/markdown";
import { formatCurrency } from "~/lib/number-format";
import { scaleEstimate } from "~/lib/nutrition-estimates";
import { formatEstimate } from "~/lib/nutrition-format";
import { costPerNutrient, proteinPer100Kcal } from "~/lib/nutrition-intel";
import type {
  CalculateTotalsResult,
  RecipeCosting,
} from "~/lib/recipe-costing";
import { SectionPair } from "~/ui/data-table/indexed-sections";
import { Panel } from "~/ui/layout/panel";
import { Row } from "~/ui/layout/row";
import { Section } from "~/ui/layout/section";
import { Stack } from "~/ui/layout/stack";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/text/description";
import { Eyebrow } from "~/ui/text/eyebrow";

import {
  buildRecipeKicker,
  getEffectiveServings,
  getIngredientName,
} from "../../entity/presentation/recipe-utils";
import {
  buildDisplayQuantities,
  gramMapFromCosting,
  IngredientModifier,
  IngredientQuantities,
  ingredientRowGrid,
} from "./ingredient-quantities";
import { RecipeHero } from "./recipe-hero";
import { RecipeInstructions } from "./recipe-instructions";
import { RecipePartHeading } from "./recipe-part-heading";

// Macro split for the vitals card: each macro's color (warm chart ramp) + its
// calorie density, so the proportion bar is weighted by energy contribution.
const MACRO_DEFS = [
  { key: "protein", label: "Protein", color: "var(--chart-1)", kcalPerG: 4 },
  { key: "fat", label: "Fat", color: "var(--chart-3)", kcalPerG: 9 },
  { key: "carbs", label: "Carbs", color: "var(--chart-5)", kcalPerG: 4 },
] as const;

/** The Read view's cost + macro card: a cost/calorie headline, an energy-
 * weighted macro proportion bar, and the P/F/C grams. Toggled by the reader. */
function VitalsPanel({
  stats,
  show,
  onToggle,
}: {
  stats: StoredNutritionTotals & { basisLabel: string };
  show: boolean;
  onToggle: () => void;
}) {
  const macros = MACRO_DEFS.map((m) => {
    const estimate = stats.nutrition[m.key];
    return {
      label: m.label,
      color: m.color,
      estimate,
      kcal: hasKnownEstimate(estimate) ? estimate.lower * m.kcalPerG : 0,
    };
  });
  const macroKcal = sumBy(macros, (m) => m.kcal);

  // Two small nutrient-density figures, re-expressed from the same cost/kcal/
  // protein numbers already shown above — no new engine call, just division
  // (see nutrition-intel.ts). Null-safe: a recipe missing protein or calorie
  // data just omits these rather than showing a bogus ratio.
  const exactValue = (estimate: MeasureEstimate) =>
    estimate.status === "complete" &&
    (estimate.upper == null || estimate.upper === estimate.lower)
      ? estimate.lower
      : undefined;
  const proteinDensity = proteinPer100Kcal(
    exactValue(stats.nutrition.protein),
    exactValue(stats.nutrition.kcal),
  );
  const costPerProteinGram = costPerNutrient(
    exactValue(stats.cost),
    exactValue(stats.nutrition.protein),
  );

  return (
    <aside className="w-full lg:w-[230px] lg:self-start lg:justify-self-end">
      {show ? (
        <Panel tone="default" className="p-3">
          <Row align="center" justify="between" className="mb-2">
            <span className="eyebrow">{stats.basisLabel}</span>
            <Button
              variant="ghost"
              size="icon"
              onClick={onToggle}
              aria-label="Hide nutrition and cost"
              className="size-11 shrink-0 text-muted-foreground hover:text-foreground"
            >
              <EyeSlashIcon className="size-3.5" />
            </Button>
          </Row>

          <div className="mb-3 space-y-1">
            <div className="font-heading text-lg font-semibold tracking-tight">
              {formatEstimate(stats.cost, "cost")}
            </div>
            <div className="font-mono text-sm text-muted-foreground tabular-nums">
              {formatEstimate(stats.nutrition.kcal, "kcal", "kcal")}
            </div>
          </div>

          {macroKcal > 0 && (
            <>
              <div className="flex h-2 overflow-hidden rounded-full bg-muted">
                {macros.map((m) => (
                  <div
                    key={m.label}
                    style={{
                      width: `${(m.kcal / macroKcal) * 100}%`,
                      backgroundColor: m.color,
                    }}
                  />
                ))}
              </div>
              <Description size="2xs" className="mt-1">
                Macro mix uses known lower amounts.
              </Description>
            </>
          )}
          <dl className="mt-2 space-y-2">
            {macros.map((macro) => (
              <div
                key={macro.label}
                className="flex flex-wrap items-baseline justify-between gap-x-2"
              >
                <dt className="text-2xs text-muted-foreground">
                  {macro.label}
                </dt>
                <dd className="font-mono text-xs tabular-nums">
                  {formatEstimate(macro.estimate, "macro", "g")}
                </dd>
              </div>
            ))}
          </dl>

          {(proteinDensity != null || costPerProteinGram != null) && (
            <Row
              align="center"
              justify="between"
              gap="sm"
              className="mt-2 border-t border-border/60 pt-2 text-2xs text-muted-foreground"
            >
              {proteinDensity != null && (
                <span>{proteinDensity.toFixed(1)}g protein / 100 kcal</span>
              )}
              {costPerProteinGram != null && (
                <span>{formatCurrency(costPerProteinGram)} / g protein</span>
              )}
            </Row>
          )}
        </Panel>
      ) : (
        <Button
          variant="ghost"
          size="sm"
          onClick={onToggle}
          className="min-h-11 text-muted-foreground hover:text-foreground"
        >
          <EyeIcon className="size-3.5" />
          Show nutrition &amp; cost
        </Button>
      )}
    </aside>
  );
}

interface RecipeMagazineViewProps {
  recipe: RecipeOut;
  /** Costing rollup — null while loading; the kicker degrades gracefully. */
  totals: CalculateTotalsResult | null;
  /**
   * Per-ingredient engine result — null while loading. Supplies the derived
   * gram weight for ingredients whose written amount carries no weight (e.g.
   * "2 tsp ground ginger" → "3 g"), so the ledger matches the table view.
   */
  costing: RecipeCosting | null;
  nutrition: NutritionEstimate | null;
  nutritionBasisLabel: string;
  nutritionFactor?: number;
}

/**
 * Ingredient ledger: mono quantity gutter + name, dashed rules, click a row
 * to strike it off while cooking. The source's raw line lives in the tooltip.
 */
function IngredientLedger({
  recipe,
  gramById,
}: {
  recipe: RecipeOut;
  gramById: ReturnType<typeof gramMapFromCosting>;
}) {
  const [struck, setStruck] = useState<Set<string>>(new Set());

  const toggle = (id: string) => {
    setStruck((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  return (
    <Stack gap="md">
      {recipe.sections.map((section, sectionIndex) => (
        <div key={section.id}>
          <RecipePartHeading
            sectionName={section.name}
            index={sectionIndex}
            total={recipe.sections.length}
            className="mb-1"
          />
          <ul className="my-0 ml-0 list-none divide-y divide-dashed divide-border">
            {section.ingredients.map((ing) => {
              const name = getIngredientName(ing);
              const isStruck = struck.has(ing.id);
              const quantities = buildDisplayQuantities(ing, gramById);
              // Strike-off lives on the quantity gutter (a button), so the name
              // can be a dotted popover-link — hover for the entity preview,
              // click to open it — without the two interactions colliding.
              const ref =
                ing.type === "ingredient"
                  ? {
                      entity: "ingredient" as const,
                      id: ing.ingredient.id,
                    }
                  : ing.type === "recipe"
                    ? {
                        entity: "recipe" as const,
                        id: ing.recipe.id,
                      }
                    : null;
              return (
                <li
                  key={ing.id}
                  className={cn(ingredientRowGrid, "py-2 md:py-0.5")}
                >
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-pressed={isStruck}
                    onClick={() => toggle(ing.id)}
                    aria-label={`${isStruck ? "Restore" : "Cross off"} ${name}`}
                    title={
                      ing.rawLine && ing.rawLine !== name
                        ? ing.rawLine
                        : "Cross off"
                    }
                    className="min-h-11 min-w-11 cursor-pointer px-1 text-left md:min-h-0 md:min-w-0"
                  >
                    <IngredientQuantities
                      quantities={quantities}
                      className={cn("text-xs", isStruck && "opacity-40")}
                    />
                  </Button>
                  <span
                    className={cn(
                      "text-sm leading-snug",
                      isStruck && "text-muted-foreground line-through",
                    )}
                  >
                    {ref ? (
                      <EntityRefLink
                        entity={ref.entity}
                        id={ref.id}
                        name={name}
                      />
                    ) : (
                      name
                    )}
                    <IngredientModifier modifier={ing.modifier} />
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </Stack>
  );
}

export function RecipeMagazineView({
  recipe,
  totals,
  costing,
  nutrition,
  nutritionBasisLabel,
  nutritionFactor = 1,
}: RecipeMagazineViewProps) {
  const servings = getEffectiveServings(recipe);
  // Per-portion basis: explicit servings, else the yield count labelled by unit
  // (e.g. "/ cup", "/ churro"); falls back to "each".

  // Ingredient id → derived gram weight, from the same engine the table uses.
  const gramById = useMemo(() => gramMapFromCosting(costing), [costing]);

  // Makes/Serves on the eyebrow; the cost + macro split (the macro atom — per
  // serving when there's a basis, else total) lives in a toggleable vitals card
  // to the right of the headnote, so the reader can hide the numbers.
  const kicker = buildRecipeKicker({ yield: recipe.yield, servings }).join(
    "  ·  ",
  );
  const stats =
    totals && nutrition
      ? {
          basisLabel: nutritionBasisLabel,
          cost: scaleEstimate(totals.estimates.cost, nutritionFactor),
          nutrition,
        }
      : null;
  const hasStats = stats != null;
  const [showVitals, setShowVitals] = useState(true);

  return (
    <Stack gap="sm">
      {/* Open-book spread: ingredients column + method column, no boxes */}
      <SectionPair>
        <Section
          title="Ingredients"
          headingAs="h2"
          className="lg:sticky lg:top-[calc(var(--app-chrome-top)+var(--record-title-height,0px)+0.5rem)] lg:h-fit"
        >
          <IngredientLedger recipe={recipe} gramById={gramById} />
        </Section>

        <Section title="Method" headingAs="h2">
          <RecipeInstructions recipe={recipe} />
        </Section>
      </SectionPair>

      <RecipeHero recipe={recipe} />

      {kicker && (
        <Eyebrow className="border-b border-foreground pb-2 tracking-[0.12em]">
          {kicker}
        </Eyebrow>
      )}

      {/* Headnote (left) + a toggleable cost/macro card (right) — the card
          fills the rail beside the prose instead of leaving dead space. */}
      {(recipe.notes || hasStats) && (
        <div className="grid gap-6 lg:grid-cols-[1fr_230px] lg:gap-12">
          <div>
            {recipe.notes && (
              <MarkdownText className="max-w-prose text-muted-foreground">
                {recipe.notes}
              </MarkdownText>
            )}
          </div>
          {hasStats && stats && (
            <VitalsPanel
              stats={stats}
              show={showVitals}
              onToggle={() => setShowVitals((v) => !v)}
            />
          )}
        </div>
      )}
    </Stack>
  );
}

type RecipeOut = DetailRecordOf<"recipe">;
