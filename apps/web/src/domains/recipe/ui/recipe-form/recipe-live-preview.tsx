import type { FC } from "react";
import { type Control, useWatch } from "react-hook-form";

import { buildRecipeKicker } from "~/entity/presentation/recipe-utils";
import { MarkdownText } from "~/entity/prose/markdown";
import { recipeYieldServingBounds } from "~/lib/recipe-servings";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { Eyebrow } from "~/ui/primitives/eyebrow";
import { tryFormatAmount } from "~/ui/primitives/format-amount";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  type DisplayQuantity,
  IngredientQuantities,
} from "../ingredient-quantities";
import { RecipePartHeading } from "../recipe-part-heading";
import { parseDraftYield } from "./recipe-form-utils";
import type { RecipeFormValues } from "./types";

/** Safe quantity formatting over possibly-partial draft amounts. */
function formatDraftQty(
  amounts:
    | Array<{
        value?: number | null;
        upperValue?: number | null;
        unit?: string | null;
      }>
    | undefined,
): DisplayQuantity[] {
  return (amounts ?? []).flatMap((a) =>
    a?.value == null
      ? []
      : [
          {
            text: tryFormatAmount({
              value: a.value,
              upperValue: a.upperValue ?? undefined,
              unit: a.unit ?? "",
            }),
            derived: false,
            estimated: false,
          },
        ],
  );
}

/**
 * Live cookbook-spread preview of the recipe form: kicker, ingredient ledger,
 * serif step numerals — the read view's language, fed straight from form
 * state. Read-only; renders draft data defensively (rows may be half-typed).
 */
export const RecipeLivePreview: FC<{
  control: Control<RecipeFormValues>;
}> = ({ control }) => {
  const values = useWatch({ control });

  const sections = values.sections ?? [];
  const parsedYield = parseDraftYield(values.yield);
  const kicker = buildRecipeKicker({
    yield: values.yield,
    servings: values.servings ?? recipeYieldServingBounds(parsedYield),
  }).join(" · ");

  // Steps number continuously across sections.
  const stepStarts: number[] = [];
  let stepCount = 0;
  for (const section of sections) {
    stepStarts.push(stepCount);
    stepCount += section?.instructions?.length ?? 0;
  }

  return (
    <Stack>
      <div>
        <h3 className="my-0 font-editorial text-lg font-bold tracking-tight break-words">
          {values.name?.trim() || "Untitled recipe"}
        </h3>
        {kicker && (
          <Eyebrow className="mt-1 border-b border-foreground pb-1">
            {kicker}
          </Eyebrow>
        )}
      </div>

      {/* Notes markdown, headnote-style — mirrors the detail view's placement. */}
      {values.notes?.trim() && (
        <MarkdownText className="text-xs text-muted-foreground">
          {values.notes}
        </MarkdownText>
      )}

      {sections.map((section, sectionIndex) => (
        <Stack
          // oxlint-disable-next-line react/no-array-index-key -- Draft sections are positional form values without stable ids; content changes while typing.
          key={sectionIndex}
          gap="sm"
        >
          <RecipePartHeading
            sectionName={section?.name}
            index={sectionIndex}
            total={sections.length}
          />

          {(section?.ingredients?.length ?? 0) > 0 && (
            <RecordList aria-label="Ingredients">
              {section?.ingredients?.map((ing, ingredientIndex) => {
                const name =
                  (ing?.type === "recipe"
                    ? ing?.recipe?.name
                    : ing?.ingredient?.name) || "…";
                const optionNames = (ing?.options ?? [])
                  .map((opt) => opt?.name?.trim())
                  .filter((optName): optName is string => Boolean(optName));
                return (
                  <RecordRow
                    // oxlint-disable-next-line react/no-array-index-key -- Draft ingredient rows are positional form values without stable ids; content changes while typing.
                    key={ingredientIndex}
                    primary={
                      <span className="min-w-0 break-words whitespace-normal">
                        {name}
                        {optionNames.length > 0 && (
                          <span className="text-xs text-muted-foreground">
                            {" or "}
                            {optionNames.join(" or ")}
                          </span>
                        )}
                        {ing?.optional && (
                          <span className="ml-1 text-2xs text-muted-foreground italic">
                            (optional)
                          </span>
                        )}
                      </span>
                    }
                    trailing={
                      <IngredientQuantities
                        quantities={formatDraftQty(ing?.amounts)}
                        className="text-2xs"
                      />
                    }
                  />
                );
              })}
            </RecordList>
          )}

          {(section?.instructions?.length ?? 0) > 0 && (
            <Stack as="ol" gap="sm" className="my-0 ml-0 list-none">
              {section?.instructions?.map((inst, instructionIndex) => {
                const stepNumber =
                  (stepStarts[sectionIndex] ?? 0) + instructionIndex + 1;
                return (
                  <Row
                    as="li"
                    // oxlint-disable-next-line react/no-array-index-key -- Draft instructions are positional form values without stable ids; duplicate text is valid.
                    key={instructionIndex}
                    gap="sm"
                  >
                    <span className="w-5 shrink-0 text-right font-editorial text-base leading-snug font-medium text-primary italic">
                      {stepNumber}
                    </span>
                    <span className="min-w-0 text-xs/relaxed">
                      {inst?.instruction || "…"}
                    </span>
                  </Row>
                );
              })}
            </Stack>
          )}
        </Stack>
      ))}

      {sections.every(
        (s) =>
          (s?.ingredients?.length ?? 0) === 0 &&
          (s?.instructions?.length ?? 0) === 0,
      ) && (
        <p className="text-xs text-muted-foreground italic">
          The page builds itself as you type.
        </p>
      )}
    </Stack>
  );
};
