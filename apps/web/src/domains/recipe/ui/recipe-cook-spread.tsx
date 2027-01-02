import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { preferredImageUrl } from "@cubby/schemas/image-summary";
import { type RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { SHARED_COPY } from "@cubby/schemas/values/shared-copy";
import { cn } from "cn";
import { useMemo, useState } from "react";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { useEntityDisplayImage } from "~/entity/entity-media/entity-display-images";
import { getRecipeNutritionBasis } from "~/entity/presentation/recipe-utils";
import type { WakeLockState } from "~/lib/hooks/use-wake-lock";
import { formatCount } from "~/lib/number-format";
import { scaleEstimate } from "~/lib/nutrition-estimates";
import { compactCostText } from "~/lib/nutrition-format";
import {
  buildWeightPresentation,
  resolveQuantityDisplay,
  type UnitSystemPreference,
} from "~/lib/quantity-presentation";
import {
  applySubRecipeDecision,
  collectSubRecipeLinePaths,
} from "~/lib/recipe-decisions";
import { getRecipeIngredientName } from "~/lib/recipe-graph";
import { toggleInSet } from "~/lib/toggle-in-set";
import { Image } from "~/ui/domain/image";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { Picker } from "~/ui/forms/picker";
import { DrinkIcon } from "~/ui/icons/drink.gen";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { EmptyState } from "~/ui/primitives/empty-state";
import { tryFormatAmount } from "~/ui/primitives/format-amount";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import type { RecipeTreeNode, RecipeTreeRow } from "./recipe-tree";
import type { RecipeWorkflowModel, SummaryLine } from "./recipe-workflow-model";
import { summaryLineFor } from "./recipe-workflow-model";
import {
  formatRichText,
  parseRichTextSafe,
  richTextIngredientNames,
} from "./richtext";

type RecipeOut = DetailRecordOf<"recipe">;

// ── Mise en place ───────────────────────────────────────────────────────────

const amountLabel = (
  line: SummaryLine,
  preference: UnitSystemPreference,
): string | null => {
  const authored = line.row.resolved.amounts[0];
  const grams = line.grams;
  const massLabel =
    grams == null
      ? null
      : resolveQuantityDisplay(
          grams,
          "g",
          buildWeightPresentation(grams),
          preference,
          line.gramsUpper != null && line.gramsUpper > grams
            ? line.gramsUpper
            : null,
        ).primary;
  if ((preference === "metric" || preference === "us") && grams != null) {
    return massLabel;
  }
  return authored ? tryFormatAmount(authored) : massLabel;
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
  resolved,
  model,
  decisions,
  onDecisionsChange,
  preference,
}: {
  row: RecipeTreeRow;
  resolved: Extract<RecipeTreeRow["resolved"], { kind: "recipe" }>;
  model: RecipeWorkflowModel;
  decisions: RecipeDecisions;
  onDecisionsChange: (next: RecipeDecisions) => void;
  preference: UnitSystemPreference;
}) {
  const subRecipeId = resolved.targetId;
  const isOnHand = resolved.subRecipeMode === "on_hand";
  const parts =
    row.kind === "subrecipe" ? partsProse(row.child, preference) : "";
  return (
    <div className="mt-1 ml-6 flex flex-col gap-1 text-xs">
      <Picker
        mode="segmented"
        label={`${resolved.name}: make or use already made`}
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
      {parts ? (
        <span className="text-muted-foreground italic">{parts}</span>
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
  model: RecipeWorkflowModel;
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
  const sections = tree.sections.map((section) => ({
    ...section,
    rows: section.rows.filter((row) => !row.resolved.excluded),
  }));
  const visible = sections.flatMap((section) => section.rows);
  const readyCount = visible.filter((row) => staged.has(row.linePath)).length;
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
          {readyCount}/{visible.length} ready
        </span>
      </Row>
      <Stack gap="md">
        {sections.map(({ rows, ...section }) => {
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
                          resolved={row.resolved}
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
  tokens: ReturnType<typeof parseRichTextSafe>;
  /** Line ids this step mentions. */
  lineIds: Set<string>;
};

type CookIngredientOccurrence = Pick<RecipeTreeRow, "linePath"> & {
  resolved: Pick<RecipeTreeRow["resolved"], "name">;
  authoredName?: string;
};

export function cookIngredientPath(
  name: string,
  local: readonly CookIngredientOccurrence[],
  all: readonly CookIngredientOccurrence[],
): string | undefined {
  const key = name.trim().toLowerCase();
  const words = (text: string) => text.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const keyTokens = words(key);
  const containsWords = (longer: string[], shorter: string[]) =>
    shorter.length > 0 &&
    longer.some((_, index) =>
      shorter.every((word, offset) => longer[index + offset] === word),
    );
  const exact = (row: CookIngredientOccurrence) =>
    row.resolved.name.toLowerCase() === key ||
    row.authoredName?.toLowerCase() === key;
  const loose = (row: CookIngredientOccurrence) =>
    keyTokens.length > 0 &&
    [row.resolved.name, row.authoredName].some((value) => {
      if (!value) return false;
      const candidateTokens = words(value.toLowerCase());
      return (
        containsWords(candidateTokens, keyTokens) ||
        containsWords(keyTokens, candidateTokens)
      );
    });
  for (const [rows, matches] of [
    [local, exact],
    [all, exact],
    [local, loose],
    [all, loose],
  ] as const) {
    const hits = rows.filter(matches);
    if (hits.length) return hits.length === 1 ? hits[0]?.linePath : undefined;
  }
  return undefined;
}

const buildSteps = (model: RecipeWorkflowModel): CookStep[] => {
  const recipe = model.scaledRecipe;
  const rowsBySection = new Map(
    model.tree?.sections.map((section) => [
      section.id,
      section.rows.flatMap(({ linePath, resolved, row }) =>
        resolved.excluded
          ? []
          : [
              {
                linePath,
                resolved,
                authoredName: getRecipeIngredientName(row),
              },
            ],
      ),
    ]),
  );
  const allRows = [...rowsBySection.values()].flat();
  const names = allRows.flatMap((row) => [row.resolved.name, row.authoredName]);
  return recipe.sections.flatMap((section) =>
    section.instructions.map((instruction, index) => {
      const tokens = parseRichTextSafe(instruction.instruction, names);
      const lineIds = new Set<string>();
      const localRows = rowsBySection.get(section.id) ?? [];
      for (const name of richTextIngredientNames(tokens)) {
        const path = cookIngredientPath(name, localRows, allRows);
        if (path) lineIds.add(path);
      }
      return {
        key: `${section.id}-${index}`,
        tokens,
        lineIds,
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
}: {
  model: RecipeWorkflowModel;
  steps: CookStep[];
  done: ReadonlySet<string>;
  onToggleDone: (key: string) => void;
  onFocusStep: (key: string | null) => void;
  currentKey: string | null;
  large: boolean;
  preference: UnitSystemPreference;
}) {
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
    return <EmptyState size="inline">No method recorded yet.</EmptyState>;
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
                  {formatRichText(step.tokens, (name) => {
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
                  })}
                </span>
              </Row>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

// ── Cost of the batch ──────────────────────────────────────────────────────

/** What this batch costs and weighs; the ingredient tables show it in their totals. */
function BatchCost({
  recipe,
  model,
  factor,
}: {
  recipe: RecipeOut;
  model: RecipeWorkflowModel;
  factor: number;
}) {
  const totals = model.totals;
  if (!totals) return null;
  const cost = totals.estimates.cost;
  if (cost.status !== "complete" && cost.status !== "partial") return null;
  const basis = getRecipeNutritionBasis(recipe, "serving", factor);
  return (
    <KeyNumbers
      layout="inline"
      label="Cost of this batch"
      items={[
        { label: "to cook", value: compactCostText(cost), money: true },
        ...(basis.hasServing
          ? [
              {
                label: "per serving",
                value: compactCostText(
                  scaleEstimate(cost, basis.factor, basis.upperFactor),
                ),
                money: true,
              },
            ]
          : []),
        ...(totals.weight > 0
          ? [
              {
                label: "total weight",
                value: `${formatCount(totals.weight)} g`,
              },
            ]
          : []),
      ]}
    />
  );
}

interface RecipeCookSpreadProps {
  recipe: RecipeOut;
  model: RecipeWorkflowModel;
  factor: number;
  unitPreference: UnitSystemPreference;
  decisions: RecipeDecisions;
  onDecisionsChange: (next: RecipeDecisions) => void;
  /** The workflow's lock, so the screen stays awake through a change of view. */
  wakeLock: WakeLockState;
  /** Another view is showing; ticked steps are kept. */
  hidden: boolean;
}

/**
 * Editorial spread for cooking: the dish's photo, a staged mise-en-place, and
 * numbered steps. Kitchen mode keeps the screen awake, enlarges the type, hides the art, and lights only the
 * ingredients the current (or hovered) step uses.
 */
export function RecipeCookSpread({
  recipe,
  model,
  factor,
  unitPreference,
  decisions,
  onDecisionsChange,
  wakeLock,
  hidden,
}: RecipeCookSpreadProps) {
  const [kitchen, setKitchen] = useState(false);
  const [done, setDone] = useState<ReadonlySet<string>>(new Set());
  const [hoveredStep, setHoveredStep] = useState<string | null>(null);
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
  const toggleKitchen = () => {
    const next = !kitchen;
    setKitchen(next);
    if (wakeLock.supported) wakeLock.setEnabled(next);
  };

  return (
    <article
      hidden={hidden}
      className={cn(
        "mx-auto w-full max-w-5xl min-w-0 flex-col gap-6",
        !hidden && "flex",
      )}
    >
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
        <Row align="center" className="print:hidden">
          <Button
            type="button"
            variant={kitchen ? "default" : "outline"}
            size="sm"
            aria-pressed={kitchen}
            onClick={toggleKitchen}
            title={
              wakeLock.supported
                ? "Keeps the screen awake and enlarges the type"
                : "Enlarges the type. This browser can't keep the screen awake"
            }
          >
            <DrinkIcon />
            {kitchen
              ? wakeLock.supported && wakeLock.active
                ? `${SHARED_COPY.cooking.kitchenMode} · awake`
                : `${SHARED_COPY.cooking.kitchenMode} on`
              : SHARED_COPY.cooking.kitchenMode}
          </Button>
        </Row>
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
        />
      </div>
      <BatchCost recipe={recipe} model={model} factor={factor} />
    </article>
  );
}
