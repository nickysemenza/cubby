import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { preferredImageUrl } from "@cubby/schemas/image-summary";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { CoffeeIcon } from "@phosphor-icons/react/dist/csr/Coffee";
import { MinusIcon } from "@phosphor-icons/react/dist/csr/Minus";
import { PauseIcon } from "@phosphor-icons/react/dist/csr/Pause";
import { PlayIcon } from "@phosphor-icons/react/dist/csr/Play";
import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import { TimerIcon } from "@phosphor-icons/react/dist/csr/Timer";
import { cn } from "cn";
import { useEffect, useMemo, useState } from "react";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { useEntityDisplayImage } from "~/entity/entity-media/entity-display-images";
import { MarkdownText } from "~/entity/prose/markdown";
import { useWakeLock } from "~/lib/hooks/use-wake-lock";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { scaleNutrition } from "~/lib/nutrition-estimates";
import {
  buildWeightPresentation,
  resolveQuantityDisplay,
  type UnitSystemPreference,
} from "~/lib/quantity-presentation";
import {
  applySubRecipeDecision,
  collectSubRecipeLinePaths,
} from "~/lib/recipe-decisions";
import { roundTo } from "~/lib/round-to";
import { toggleInSet } from "~/lib/toggle-in-set";
import { UnitSystemSwitch } from "~/ui/data-ink/quantity-display";
import { Image } from "~/ui/domain/image";
import { Picker } from "~/ui/forms/picker";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Description } from "~/ui/primitives/description";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  getEffectiveServings,
  getRecipeNutritionBasis,
  recipeTimeEntries,
} from "../../entity/presentation/recipe-utils";
import { NutritionLabel } from "../nutrition/nutrition-label";
import { FloorGlyph } from "./floor-glyph";
import { lookupIngredientRef } from "./recipe-instructions";
import type { RecipeSummaryModel, SummaryLine } from "./recipe-summary-model";
import { summaryLineFor } from "./recipe-summary-model";
import type { RecipeTreeNode, RecipeTreeRow } from "./recipe-tree";
import {
  formatRichText,
  parseRichTextSafe,
  richTextIngredientNames,
} from "./richtext";

type RecipeOut = DetailRecordOf<"recipe">;

// ── Timers ──────────────────────────────────────────────────────────────────

const DURATION_PATTERN =
  /(\d+(?:\.\d+)?)(?:\s*(?:-|–|to)\s*(\d+(?:\.\d+)?))?\s*(hours?|hrs?|minutes?|mins?|seconds?|secs?)\b/gi;

const UNIT_SECONDS = (unit: string): number => {
  const u = unit.toLowerCase();
  if (u.startsWith("h")) return 3600;
  if (u.startsWith("m")) return 60;
  return 1;
};

/** Durations quoted in a step ("simmer 20 min", "rest 5–10 minutes"). */
const parseStepDurations = (
  text: string,
): { label: string; seconds: number }[] => {
  const out: { label: string; seconds: number }[] = [];
  for (const match of text.matchAll(DURATION_PATTERN)) {
    const [label, lower, upper, unit] = match;
    if (!lower || !unit) continue;
    // A range counts down to its upper bound; check early, stop late.
    const value = Number(upper ?? lower);
    const seconds = Math.round(value * UNIT_SECONDS(unit));
    if (seconds > 0) out.push({ label: label.trim(), seconds });
  }
  return out;
};

const clockText = (seconds: number): string => {
  const s = Math.max(0, seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(h > 0 ? 2 : 1, "0");
  const ss = String(sec).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
};

type ManagedTimer = {
  id: string;
  label: string;
  stepNumber: number;
  totalSeconds: number;
  remaining: number;
  running: boolean;
};

function TimerChip({
  label,
  seconds,
  timer,
  onToggle,
}: {
  label: string;
  seconds: number;
  timer?: ManagedTimer;
  onToggle: () => void;
}) {
  const remaining = timer?.remaining ?? seconds;
  const running = timer?.running ?? false;
  const done = remaining === 0;
  const pristine = !timer || (remaining === seconds && !running);
  return (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        onToggle();
      }}
      aria-label={
        done
          ? `${label} timer finished — reset`
          : running
            ? `Pause ${label} timer, ${clockText(remaining)} left`
            : `Start ${label} timer`
      }
      className={cn(
        "inline-flex min-h-8 items-center gap-1 rounded-chip border px-2 py-0.5 font-mono text-xs tabular-nums transition-colors duration-(--brand-motion-fast) ease-cozy",
        done
          ? "border-urgency/40 bg-urgency-surface text-urgency"
          : running
            ? "border-primary/40 bg-primary/10 text-primary"
            : "border-border bg-sheet text-muted-foreground hover:text-foreground",
      )}
    >
      {running ? (
        <PauseIcon className="size-3" />
      ) : done ? (
        <TimerIcon className="size-3" />
      ) : (
        <PlayIcon className="size-3" />
      )}
      {pristine ? label : clockText(remaining)}
    </button>
  );
}

// ── Mise en place ───────────────────────────────────────────────────────────

const amountLabel = (
  line: SummaryLine,
  preference: UnitSystemPreference,
): string | null => {
  const authored = line.row.resolved.amounts[0];
  const grams = line.grams;
  if ((preference === "metric" || preference === "us") && grams != null) {
    return resolveQuantityDisplay(
      grams,
      "g",
      buildWeightPresentation(grams),
      preference,
    ).primary;
  }
  if (authored) {
    const value = formatCount(authored.value, authored.value < 10 ? 2 : 0);
    const unit = authored.unit === "whole" ? "" : ` ${authored.unit}`;
    return `${value}${unit}`;
  }
  return grams != null
    ? resolveQuantityDisplay(grams, "g", buildWeightPresentation(grams)).primary
    : null;
};

/** One line of prose for a made sub-recipe's parts ("12 g coriander, 8 g cumin…"). */
const partsProse = (
  node: RecipeTreeNode,
  preference: UnitSystemPreference,
): string =>
  node.sections
    .flatMap((section) => section.rows)
    .filter((row) => !row.resolved.excluded)
    .map((row) => {
      const line = summaryLineFor(node, row);
      const amount = amountLabel(line, preference);
      return amount ? `${amount} ${line.name}` : line.name;
    })
    .join(", ");

function SubRecipeChoice({
  row,
  model,
  decisions,
  onDecisionsChange,
  preference,
}: {
  row: RecipeTreeRow;
  model: RecipeSummaryModel;
  decisions: RecipeDecisions;
  onDecisionsChange: (next: RecipeDecisions) => void;
  preference: UnitSystemPreference;
}) {
  if (row.resolved.kind !== "recipe") return null;
  const subRecipeId = row.resolved.targetId;
  const isOnHand = row.resolved.subRecipeMode === "on_hand";
  return (
    <div className="mt-1 ml-6 flex flex-col gap-1 text-xs">
      <Picker
        mode="segmented"
        label={`${row.resolved.name}: make or use already made`}
        options={[
          { value: "make", label: "Make" },
          { value: "on_hand", label: "Use jar" },
        ]}
        value={isOnHand ? "on_hand" : "make"}
        onValueChange={(next) => {
          const paths = collectSubRecipeLinePaths(
            model.scaledRecipe,
            model.recipeMap,
            subRecipeId,
            decisions,
          );
          onDecisionsChange(
            applySubRecipeDecision(
              decisions,
              paths,
              row.linePath,
              { subRecipeMode: next === "on_hand" ? "on_hand" : undefined },
              "all",
            ),
          );
        }}
      />
      {row.kind === "subrecipe" ? (
        <span className="text-muted-foreground italic">
          Grind or mix {partsProse(row.child, preference)}.
        </span>
      ) : isOnHand ? (
        <span className="text-muted-foreground italic">
          Weigh from the jar — its parts are skipped.
        </span>
      ) : null}
    </div>
  );
}

function MiseEnPlace({
  model,
  decisions,
  onDecisionsChange,
  preference,
  focusIds,
  large,
}: {
  model: RecipeSummaryModel;
  decisions: RecipeDecisions;
  onDecisionsChange: (next: RecipeDecisions) => void;
  preference: UnitSystemPreference;
  /** Line ids the hovered/current step uses; null when no step is in focus. */
  focusIds: ReadonlySet<string> | null;
  large: boolean;
}) {
  const [staged, setStaged] = useState<ReadonlySet<string>>(new Set());
  const tree = model.tree;
  if (!tree) return <LoadingLine align="center" />;
  const lines = tree.sections.flatMap((section) =>
    section.rows
      .filter((row) => !row.resolved.excluded)
      .map((row) => summaryLineFor(tree, row)),
  );
  const multipleSections = tree.sections.length > 1;
  return (
    <section aria-label="Mise en place" className="min-w-0">
      <Row
        align="baseline"
        justify="between"
        gap="sm"
        className="mb-2 border-b border-foreground pb-1"
      >
        <h2 className="font-editorial text-lg text-foreground italic">
          Mise en place
        </h2>
        <span className="font-mono text-xs text-muted-foreground tabular-nums">
          {staged.size}/{lines.length} ready
        </span>
      </Row>
      <Stack gap="md">
        {tree.sections.map((section) => {
          const rows = section.rows.filter((row) => !row.resolved.excluded);
          if (rows.length === 0) return null;
          return (
            <div key={section.id}>
              {multipleSections || section.name ? (
                <h3 className="mb-1 text-2xs tracking-wide text-muted-foreground uppercase">
                  {section.name ?? "Ingredients"}
                </h3>
              ) : null}
              <ul className="m-0 list-none p-0">
                {rows.map((row) => {
                  const line = summaryLineFor(tree, row);
                  const isStaged = staged.has(row.linePath);
                  const dimmed =
                    focusIds !== null && !focusIds.has(row.linePath);
                  const lit = focusIds?.has(row.linePath) ?? false;
                  const amount = amountLabel(line, preference);
                  return (
                    <li
                      key={row.linePath}
                      className={cn(
                        "border-b border-border py-1.5 transition-opacity duration-(--brand-motion-fast) ease-cozy",
                        dimmed && "opacity-35",
                      )}
                    >
                      <label
                        className={cn(
                          "flex min-h-8 cursor-pointer items-baseline gap-2",
                          large ? "text-lg" : "text-sm",
                        )}
                      >
                        <Checkbox
                          checked={isStaged}
                          onCheckedChange={() =>
                            setStaged((prev) => toggleInSet(prev, row.linePath))
                          }
                          className="translate-y-0.5"
                        />
                        <span
                          className={cn(
                            "w-20 shrink-0 text-right font-mono text-xs text-muted-foreground tabular-nums",
                            lit && "text-primary",
                          )}
                        >
                          {line.estimated ? "~" : ""}
                          {amount ?? ""}
                        </span>
                        <span
                          className={cn(
                            "min-w-0 break-words",
                            isStaged && "text-muted-foreground line-through",
                            lit && "font-medium text-primary",
                          )}
                        >
                          {line.name}
                          {row.resolved.modifier ? (
                            <span className="text-muted-foreground">
                              , {row.resolved.modifier}
                            </span>
                          ) : null}
                        </span>
                      </label>
                      {row.resolved.kind === "recipe" ? (
                        <SubRecipeChoice
                          row={row}
                          model={model}
                          decisions={decisions}
                          onDecisionsChange={onDecisionsChange}
                          preference={preference}
                        />
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </Stack>
    </section>
  );
}

// ── Method ──────────────────────────────────────────────────────────────────

type CookStep = {
  key: string;
  text: string;
  /** Line ids this step mentions. */
  lineIds: Set<string>;
  durations: { label: string; seconds: number }[];
};

const buildSteps = (model: RecipeSummaryModel): CookStep[] => {
  const recipe = model.scaledRecipe;
  const names = recipe.sections.flatMap((section) =>
    section.ingredients.map((ing) =>
      ing.type === "ingredient" ? ing.ingredient.name : ing.recipe.name,
    ),
  );
  const refs = new Map<string, { id: string }>();
  for (const section of recipe.sections) {
    for (const ing of section.ingredients) {
      const name =
        ing.type === "ingredient" ? ing.ingredient.name : ing.recipe.name;
      const key = name.toLowerCase();
      if (!refs.has(key)) refs.set(key, { id: ing.id });
    }
  }
  return recipe.sections.flatMap((section) =>
    section.instructions.map((instruction, index) => {
      const tokens = parseRichTextSafe(instruction.instruction, names);
      const lineIds = new Set<string>();
      for (const name of richTextIngredientNames(tokens)) {
        const ref = lookupIngredientRef(refs, name);
        if (ref) lineIds.add(ref.id);
      }
      return {
        key: `${section.id}-${index}`,
        text: instruction.instruction,
        lineIds,
        durations: parseStepDurations(instruction.instruction),
      };
    }),
  );
};

function Method({
  model,
  steps,
  done,
  onToggleDone,
  onFocusStep,
  currentKey,
  large,
  preference,
  timers,
  onToggleTimer,
}: {
  model: RecipeSummaryModel;
  steps: CookStep[];
  done: ReadonlySet<string>;
  onToggleDone: (key: string) => void;
  onFocusStep: (key: string | null) => void;
  currentKey: string | null;
  large: boolean;
  preference: UnitSystemPreference;
  timers: ReadonlyMap<string, ManagedTimer>;
  onToggleTimer: (
    id: string,
    label: string,
    stepNumber: number,
    seconds: number,
  ) => void;
}) {
  const names = useMemo(
    () =>
      model.scaledRecipe.sections.flatMap((section) =>
        section.ingredients.map((ing) =>
          ing.type === "ingredient" ? ing.ingredient.name : ing.recipe.name,
        ),
      ),
    [model.scaledRecipe.sections],
  );
  // Build unambiguous inline scaled quantities only for non-divided ingredients
  // that appear once across the recipe, keeping times/temps/pan sizes untouched.
  const scaledAmountByName = useMemo(() => {
    const counts = new Map<string, number>();
    const labels = new Map<string, string>();
    const root = model.tree;
    if (!root) return labels;
    for (const section of root.sections) {
      for (const row of section.rows) {
        if (row.resolved.excluded) continue;
        const line = summaryLineFor(root, row);
        const key = line.name.toLowerCase();
        counts.set(key, (counts.get(key) ?? 0) + 1);
        const isDivided =
          row.resolved.quantity?.kind === "measured" &&
          Boolean(row.resolved.quantity.value.divided);
        if (isDivided) {
          counts.set(key, 2);
          continue;
        }
        const formatted = amountLabel(line, preference);
        if (formatted) labels.set(key, formatted);
      }
    }
    for (const [key, count] of counts) {
      if (count > 1) labels.delete(key);
    }
    return labels;
  }, [model.tree, preference]);
  if (steps.length === 0) {
    return <Description>No method recorded for this recipe yet.</Description>;
  }
  return (
    <section aria-label="Method" className="min-w-0">
      <h2 className="mb-3 border-b border-foreground pb-1 font-editorial text-lg text-foreground italic">
        Method
      </h2>
      <ol className="m-0 flex list-none flex-col gap-4 p-0">
        {steps.map((step, index) => {
          const isDone = done.has(step.key);
          const isCurrent = currentKey === step.key;
          return (
            <li
              key={step.key}
              onPointerEnter={() => onFocusStep(step.key)}
              onPointerLeave={() => onFocusStep(null)}
              className={cn(
                "rounded-sheet transition-colors duration-(--brand-motion-fast) ease-cozy",
                isCurrent && !isDone && "bg-well/60",
              )}
            >
              <Row
                as="button"
                type="button"
                gap="md"
                align="start"
                onClick={() => onToggleDone(step.key)}
                onFocus={() => onFocusStep(step.key)}
                onBlur={() => onFocusStep(null)}
                aria-pressed={isDone}
                className="min-h-11 w-full cursor-pointer px-2 py-1 text-left"
              >
                <span
                  aria-hidden
                  className={cn(
                    "w-10 shrink-0 text-right font-editorial leading-none text-primary italic",
                    large ? "text-5xl" : "text-4xl",
                    isDone && "text-muted-foreground/50",
                  )}
                >
                  {index + 1}
                </span>
                <span className="sr-only">Step {index + 1}: </span>
                <span
                  className={cn(
                    "flex-1 pt-1 font-editorial leading-relaxed text-foreground",
                    large ? "text-xl" : "text-base",
                    isDone && "text-muted-foreground line-through",
                  )}
                >
                  {formatRichText(
                    parseRichTextSafe(step.text, names),
                    (name) => {
                      const scaled = scaledAmountByName.get(name.toLowerCase());
                      return (
                        <span className="inline-flex flex-wrap items-baseline gap-1 font-medium">
                          <span>{name}</span>
                          {scaled ? (
                            <span className="rounded-chip bg-domain-cook-surface px-1.5 py-0 font-mono text-xs font-normal text-domain-cook tabular-nums">
                              {scaled}
                            </span>
                          ) : null}
                        </span>
                      );
                    },
                  )}
                </span>
              </Row>
              {step.durations.length > 0 ? (
                <Row gap="xs" wrap className="pb-1 pl-14">
                  {step.durations.map((duration, durationIndex) => {
                    const timerId = `${step.key}-${durationIndex}`;
                    return (
                      <TimerChip
                        key={timerId}
                        label={duration.label}
                        seconds={duration.seconds}
                        timer={timers.get(timerId)}
                        onToggle={() =>
                          onToggleTimer(
                            timerId,
                            duration.label,
                            index + 1,
                            duration.seconds,
                          )
                        }
                      />
                    );
                  })}
                </Row>
              ) : null}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

// ── Header + economics ──────────────────────────────────────────────────────

function ServingsStepper({
  recipe,
  factor,
  onFactorChange,
}: {
  recipe: RecipeOut;
  factor: number;
  onFactorChange: (factor: number) => void;
}) {
  const baseServings = getEffectiveServings(recipe);
  if (baseServings == null || baseServings <= 0) {
    return (
      <Row align="center" gap="xs">
        <Button
          type="button"
          variant="outline"
          size="icon-sm"
          aria-label="Halve the recipe"
          disabled={factor <= 0.25}
          onClick={() => onFactorChange(Math.max(0.25, factor / 2))}
        >
          <MinusIcon />
        </Button>
        <span className="min-w-12 text-center font-mono text-sm tabular-nums">
          {formatCount(factor, 2)}×
        </span>
        <Button
          type="button"
          variant="outline"
          size="icon-sm"
          aria-label="Double the recipe"
          onClick={() => onFactorChange(factor * 2)}
        >
          <PlusIcon />
        </Button>
      </Row>
    );
  }
  const servings = roundTo(baseServings * factor, 2);
  const step = (delta: number) => {
    const next = Math.max(1, Math.round(servings) + delta);
    onFactorChange(next / baseServings);
  };
  return (
    <Row align="center" gap="xs">
      <Button
        type="button"
        variant="outline"
        size="icon-sm"
        aria-label="One fewer serving"
        disabled={servings <= 1}
        onClick={() => step(-1)}
      >
        <MinusIcon />
      </Button>
      <span className="min-w-20 text-center text-sm">
        <span className="font-mono tabular-nums">
          {formatCount(servings, 1)}
        </span>{" "}
        servings
      </span>
      <Button
        type="button"
        variant="outline"
        size="icon-sm"
        aria-label="One more serving"
        onClick={() => step(1)}
      >
        <PlusIcon />
      </Button>
    </Row>
  );
}

function Economics({
  recipe,
  model,
  factor,
}: {
  recipe: RecipeOut;
  model: RecipeSummaryModel;
  factor: number;
}) {
  const totals = model.totals;
  if (!totals) return null;
  const cost = totals.estimates.cost;
  const basis = getRecipeNutritionBasis(recipe, "serving", factor);
  const servings = getEffectiveServings(model.scaledRecipe);
  const costLower =
    cost.status === "complete" || cost.status === "partial" ? cost.lower : null;
  return (
    <Disclosure
      summary="Economics & nutrition"
      keepFolded
      className="border-t border-foreground pt-2"
      meta={
        costLower != null ? (
          <>
            {formatCurrency(costLower)} to cook
            {cost.status === "partial" ? <FloorGlyph /> : null}
          </>
        ) : undefined
      }
    >
      <div className="flex flex-wrap items-start gap-6 pt-2">
        <dl className="grid min-w-40 gap-2 text-sm">
          <div>
            <dt className="text-2xs tracking-wide text-muted-foreground uppercase">
              Cost to cook
            </dt>
            <dd className="font-mono tabular-nums">
              {costLower != null ? formatCurrency(costLower) : "—"}
              {cost.status === "partial" ? <FloorGlyph /> : null}
            </dd>
          </div>
          {servings != null && servings > 0 && costLower != null ? (
            <div>
              <dt className="text-2xs tracking-wide text-muted-foreground uppercase">
                Per serving
              </dt>
              <dd className="font-mono tabular-nums">
                {formatCurrency(costLower / servings, 2)}
              </dd>
            </div>
          ) : null}
          <div>
            <dt className="text-2xs tracking-wide text-muted-foreground uppercase">
              Weight
            </dt>
            <dd className="font-mono tabular-nums">
              {formatCount(totals.weight)} g
            </dd>
          </div>
          {cost.status === "partial" ? (
            <Description size="xs" className="max-w-56">
              Figures marked ◐ are floors: some ingredients have no price or
              nutrition yet.
            </Description>
          ) : null}
        </dl>
        <NutritionLabel
          estimates={scaleNutrition(totals.estimates.nutrition, basis.factor)}
          servingLabel={basis.label}
        />
      </div>
    </Disclosure>
  );
}

interface RecipeCookSpreadProps {
  recipe: RecipeOut;
  model: RecipeSummaryModel;
  factor: number;
  onFactorChange: (factor: number) => void;
  unitPreference: UnitSystemPreference;
  onUnitPreferenceChange: (next: UnitSystemPreference) => void;
  decisions: RecipeDecisions;
  onDecisionsChange: (next: RecipeDecisions) => void;
}

/**
 * Editorial spread for cooking: serif title, hero photo and headnote, a staged
 * mise-en-place, and numbered steps with working timers. Kitchen mode keeps
 * the screen awake, enlarges the type, hides the art, and lights only the
 * ingredients the current (or hovered) step uses.
 */
export function RecipeCookSpread({
  recipe,
  model,
  factor,
  onFactorChange,
  unitPreference,
  onUnitPreferenceChange,
  decisions,
  onDecisionsChange,
}: RecipeCookSpreadProps) {
  const wakeLock = useWakeLock();
  const [kitchen, setKitchen] = useState(false);
  const [done, setDone] = useState<ReadonlySet<string>>(new Set());
  const [hoveredStep, setHoveredStep] = useState<string | null>(null);
  const [timers, setTimers] = useState<Map<string, ManagedTimer>>(
    () => new Map(),
  );
  const hasRunningTimers = useMemo(() => {
    for (const timer of timers.values()) {
      if (timer.running) return true;
    }
    return false;
  }, [timers]);
  useEffect(() => {
    if (!hasRunningTimers) return;
    const id = window.setInterval(() => {
      setTimers((prev) => {
        const next = new Map(prev);
        for (const [key, timer] of next) {
          if (!timer.running) continue;
          if (timer.remaining <= 1) {
            next.set(key, { ...timer, remaining: 0, running: false });
          } else {
            next.set(key, { ...timer, remaining: timer.remaining - 1 });
          }
        }
        return next;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, [hasRunningTimers]);

  const toggleTimer = (
    id: string,
    label: string,
    stepNumber: number,
    seconds: number,
  ) => {
    setTimers((prev) => {
      const next = new Map(prev);
      const existing = next.get(id);
      if (!existing) {
        next.set(id, {
          id,
          label,
          stepNumber,
          totalSeconds: seconds,
          remaining: seconds,
          running: true,
        });
      } else if (existing.remaining === 0) {
        next.delete(id);
      } else {
        next.set(id, { ...existing, running: !existing.running });
      }
      return next;
    });
  };

  const activeTimers = useMemo(
    () =>
      [...timers.values()].filter(
        (t) => t.running || t.remaining < t.totalSeconds,
      ),
    [timers],
  );
  const steps = useMemo(() => buildSteps(model), [model]);
  const currentKey = kitchen
    ? (steps.find((step) => !done.has(step.key))?.key ?? null)
    : null;
  const focusKey = hoveredStep ?? currentKey;
  const focusStep = focusKey
    ? steps.find((step) => step.key === focusKey)
    : undefined;
  const focusIds =
    focusStep && focusStep.lineIds.size > 0 ? focusStep.lineIds : null;
  const heroImage =
    useEntityDisplayImage({ entityKind: "recipe", entityId: recipe.id }) ??
    fieldValueOf(recipe.fields.displayImages)?.[0];
  const times = recipeTimeEntries(recipe.meta?.times);

  const toggleKitchen = () => {
    const next = !kitchen;
    setKitchen(next);
    if (wakeLock.supported) wakeLock.setEnabled(next);
  };

  return (
    <article className="mx-auto flex w-full max-w-5xl min-w-0 flex-col gap-6">
      <header className="flex flex-col gap-4">
        {!kitchen && heroImage ? (
          <Image
            src={preferredImageUrl(heroImage)}
            alt={recipe.name}
            fit="cover"
            className="aspect-[16/7] w-full rounded-sheet"
            displayWidth={1200}
          />
        ) : null}
        <h1
          className={cn(
            "font-editorial leading-tight tracking-tight text-foreground",
            kitchen ? "text-3xl" : "text-4xl",
          )}
        >
          {recipe.name}
        </h1>
        {!kitchen && recipe.notes ? (
          <MarkdownText className="max-w-prose font-editorial text-base leading-relaxed text-muted-foreground first-letter:float-left first-letter:mr-1 first-letter:font-editorial first-letter:text-5xl first-letter:leading-none first-letter:text-foreground">
            {recipe.notes}
          </MarkdownText>
        ) : null}
        <Row
          align="center"
          wrap
          gap="md"
          className="border-y border-border py-2 print:hidden"
        >
          <ServingsStepper
            recipe={recipe}
            factor={factor}
            onFactorChange={onFactorChange}
          />
          {times.map((time) => (
            <span key={time.label} className="text-xs text-muted-foreground">
              {time.label}{" "}
              <span className="font-mono text-foreground tabular-nums">
                {time.value}
              </span>
            </span>
          ))}
          <Row align="center" gap="sm" className="ml-auto">
            <UnitSystemSwitch
              value={unitPreference}
              onValueChange={onUnitPreferenceChange}
            />
            <Button
              type="button"
              variant={kitchen ? "default" : "outline"}
              size="sm"
              aria-pressed={kitchen}
              onClick={toggleKitchen}
              title={
                wakeLock.supported
                  ? "Kitchen mode keeps the screen awake and enlarges the type"
                  : "Kitchen mode enlarges the type (this browser can't keep the screen awake)"
              }
            >
              <CoffeeIcon />
              {kitchen
                ? wakeLock.supported && wakeLock.active
                  ? "Kitchen · awake"
                  : "Kitchen mode on"
                : "Kitchen mode"}
            </Button>
          </Row>
        </Row>
        {activeTimers.length > 0 ? (
          <Row
            align="center"
            wrap
            gap="xs"
            className="sticky top-2 z-10 rounded-sheet border border-border bg-sheet/95 px-3 py-2 shadow-sm backdrop-blur-xs print:hidden"
          >
            <span className="text-xs font-medium text-muted-foreground">
              Timers
            </span>
            {activeTimers.map((timer) => (
              <TimerChip
                key={timer.id}
                label={`Step ${timer.stepNumber} · ${timer.label}`}
                seconds={timer.totalSeconds}
                timer={timer}
                onToggle={() =>
                  toggleTimer(
                    timer.id,
                    timer.label,
                    timer.stepNumber,
                    timer.totalSeconds,
                  )
                }
              />
            ))}
          </Row>
        ) : null}
      </header>
      <div className="grid min-w-0 gap-8 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <MiseEnPlace
          model={model}
          decisions={decisions}
          onDecisionsChange={onDecisionsChange}
          preference={unitPreference}
          focusIds={focusIds}
          large={kitchen}
        />
        <Method
          model={model}
          steps={steps}
          done={done}
          onToggleDone={(key) => setDone((prev) => toggleInSet(prev, key))}
          onFocusStep={setHoveredStep}
          currentKey={currentKey}
          large={kitchen}
          preference={unitPreference}
          timers={timers}
          onToggleTimer={toggleTimer}
        />
      </div>
      <Economics recipe={recipe} model={model} factor={factor} />
    </article>
  );
}
