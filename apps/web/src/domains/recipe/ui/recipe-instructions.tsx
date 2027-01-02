import { cn } from "cn";
import { useMemo, useState } from "react";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { getRecipeIngredientName } from "~/lib/recipe-graph";
import { toggleInSet } from "~/lib/toggle-in-set";
import { Description } from "~/ui/primitives/description";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { RecipePartHeading } from "./recipe-part-heading";
import { formatRichText, parseRichTextSafe } from "./richtext";

/** What a step's inline ingredient pill knows about its line. */
export type InstructionIngredientRef = {
  /** Stable line key shared with the formula table for cross-highlighting. */
  id: string;
  /** Scaled amount at the current scale and unit preference (`50 ml`). */
  amount?: string | null;
};

interface RecipeInstructionsProps {
  recipe: RecipeOut;
  /**
   * Lowercased ingredient name → line ref. When present, matched names render
   * as pills carrying the scaled amount instead of a plain underline.
   */
  ingredientRefs?: ReadonlyMap<string, InstructionIngredientRef>;
  /** Line id currently highlighted from elsewhere (e.g. a hovered table row). */
  highlightedIngredientId?: string | null;
  /** Hovering a pill reports its line id; leaving reports null. */
  onHighlightIngredient?: (id: string | null) => void;
  /** Step numeral style: italic editorial serif (default) or technical mono. */
  numerals?: "editorial" | "mono";
}

export function ingredientWordTokens(text: string): string[] {
  return text.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

export function containsWordSequence(
  longer: readonly string[],
  shorter: readonly string[],
): boolean {
  return (
    shorter.length > 0 &&
    longer.some((_, index) =>
      shorter.every((word, offset) => longer[index + offset] === word),
    )
  );
}

/**
 * Find a step token's line: exact (case-insensitive) first, then the parser's
 * looser matches ("onion" in step text for a "yellow onion" line).
 */
export const lookupIngredientRef = (
  refs: ReadonlyMap<string, InstructionIngredientRef>,
  name: string,
): InstructionIngredientRef | undefined => {
  const key = name.trim().toLowerCase();
  const exact = refs.get(key);
  if (exact) return exact;
  const tokens = ingredientWordTokens(key);
  if (tokens.length === 0) return undefined;
  let match: InstructionIngredientRef | undefined;
  for (const [candidate, ref] of refs) {
    const candidateWords = ingredientWordTokens(candidate);
    if (
      !containsWordSequence(candidateWords, tokens) &&
      !containsWordSequence(tokens, candidateWords)
    )
      continue;
    if (match && match.id !== ref.id) return undefined;
    match = ref;
  }
  return match;
};

function IngredientPill({
  name,
  ingredientRef,
  highlighted,
  onHighlight,
}: {
  name: string;
  ingredientRef: InstructionIngredientRef;
  highlighted: boolean;
  onHighlight?: (id: string | null) => void;
}) {
  return (
    <span
      data-ingredient-id={ingredientRef.id}
      onPointerEnter={() => onHighlight?.(ingredientRef.id)}
      onPointerLeave={() => onHighlight?.(null)}
      onFocus={() => onHighlight?.(ingredientRef.id)}
      onBlur={() => onHighlight?.(null)}
      className={cn(
        "inline-flex items-baseline gap-1 rounded-chip border border-transparent bg-well box-decoration-clone px-1.5 py-px font-medium transition-colors duration-(--brand-motion-fast) ease-cozy",
        highlighted && "border-primary/40 bg-primary/10 text-primary",
      )}
    >
      {ingredientRef.amount ? (
        <span className="font-mono text-xs font-normal text-muted-foreground tabular-nums">
          {ingredientRef.amount}
        </span>
      ) : null}
      {name}
    </span>
  );
}

export function RecipeInstructions({
  recipe,
  ingredientRefs,
  highlightedIngredientId = null,
  onHighlightIngredient,
  numerals = "editorial",
}: RecipeInstructionsProps) {
  // Kitchen mode: tap a step to mark it done (dim + strike) so you don't lose
  // your place after glancing away. Local-only — no persistence needed.
  // Steps have no stable id, so key by section id + step index (matching the
  // list key), which is stable for a given recipe render.
  const [doneSteps, setDoneSteps] = useState<Set<string>>(new Set());
  const toggleStep = (key: string) => {
    setDoneSteps((prev) => toggleInSet(prev, key));
  };

  // Extract all ingredient names for rich text highlighting
  const ingredientNames = useMemo(() => {
    return recipe.sections.flatMap((section) =>
      section.ingredients.map(getRecipeIngredientName),
    );
  }, [recipe.sections]);

  return (
    <Stack gap="lg">
      {recipe.sections.map((section, sectionIndex) => (
        <div key={section.id}>
          <RecipePartHeading
            sectionName={section.name}
            index={sectionIndex}
            total={recipe.sections.length}
            className="mb-2"
          />

          <Stack as="ol" gap="sm" className="my-0 ml-0 list-none md:space-y-4">
            {section.instructions.map((instruction, stepIndex) => {
              const stepKey = `${section.id}-${stepIndex}`;
              const isDone = doneSteps.has(stepKey);
              return (
                <li key={stepKey}>
                  {/* The whole step is a large tap target (kitchen use, wet
                      hands) — a real button so keyboard/AT get it for free. */}
                  <Row
                    as="button"
                    type="button"
                    gap="sm"
                    align="start"
                    onClick={() => toggleStep(stepKey)}
                    aria-pressed={isDone}
                    className="min-h-11 w-full cursor-pointer text-left md:gap-4"
                  >
                    <span
                      className={cn(
                        numerals === "mono"
                          ? "w-8 shrink-0 pt-1.5 text-right font-mono text-xs text-muted-foreground tabular-nums"
                          : "w-8 shrink-0 text-right font-editorial text-2xl leading-none font-medium text-primary italic",
                        isDone && "text-muted-foreground",
                      )}
                    >
                      {numerals === "mono"
                        ? String(stepIndex + 1).padStart(2, "0")
                        : stepIndex + 1}
                    </span>
                    {/* Instruction text with highlighted ingredients and measurements */}
                    <span
                      className={cn(
                        "max-w-prose flex-1 pt-1 leading-relaxed text-foreground",
                        isDone && "text-muted-foreground line-through",
                      )}
                    >
                      {formatRichText(
                        parseRichTextSafe(
                          instruction.instruction,
                          ingredientNames,
                        ),
                        ingredientRefs
                          ? (name) => {
                              const ref = lookupIngredientRef(
                                ingredientRefs,
                                name,
                              );
                              return ref ? (
                                <IngredientPill
                                  name={name}
                                  ingredientRef={ref}
                                  highlighted={
                                    highlightedIngredientId === ref.id
                                  }
                                  onHighlight={onHighlightIngredient}
                                />
                              ) : (
                                <span className="font-medium">{name}</span>
                              );
                            }
                          : undefined,
                      )}
                    </span>
                  </Row>
                </li>
              );
            })}
          </Stack>

          {section.instructions.length === 0 && (
            <Description className="italic">
              No instructions for this section.
            </Description>
          )}
        </div>
      ))}
    </Stack>
  );
}

type RecipeOut = DetailRecordOf<"recipe">;
