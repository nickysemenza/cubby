import type {
  IngredientShortcode,
  RecipeShortcode,
} from "@cubby/schemas/identifiers";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { cn } from "cn";
import { type ReactNode, useMemo, useState } from "react";

import { SelectableEntityChip } from "~/entity/components/entity-ref-link";
import {
  applySubRecipeDecision,
  collectSubRecipeLinePaths,
  type DecisionLineOption,
  type DecisionLineRow,
  type DecisionRecipeGraph,
  type RecipeLineDecisionPatch,
  type ResolvedLineChoice,
} from "~/lib/recipe-decisions";
import { CheckIcon } from "~/ui/icons/check.gen";
import { MoreIcon } from "~/ui/icons/more.gen";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";

import { IngredientModifier } from "./ingredient-quantities";

type OptionChip = {
  key: string;
  entity: "recipe" | "ingredient";
  id: string;
  label: string;
  isActive: boolean;
  isDefaultBadge: boolean;
  onSelect: () => void;
};

type SubRecipeDefaultInfo = {
  subRecipeId: RecipeShortcode | null;
  defaultSubId: IngredientShortcode | null;
  defaultSubName: string | null;
  defaultOptionIdx: number;
  hasSyntheticDefaultChip: boolean;
  candidateStoreBoughtId: IngredientShortcode | null;
};

type ChoiceLineOption = DecisionLineOption & { id?: string };
type ChoiceLineRow = DecisionLineRow & {
  optional?: boolean;
  options?: readonly ChoiceLineOption[];
};

const EMPTY_DECISIONS: RecipeDecisions = {};
const EMPTY_OPTIONS: readonly ChoiceLineOption[] = [];

function resolveSubRecipeDefaultInfo(
  row: ChoiceLineRow,
  resolved: ResolvedLineChoice,
  recipeMap: Readonly<Record<string, DecisionRecipeGraph>>,
): SubRecipeDefaultInfo {
  if (row.type !== "recipe") {
    return {
      subRecipeId: null,
      defaultSubId: null,
      defaultSubName: null,
      defaultOptionIdx: -1,
      hasSyntheticDefaultChip: false,
      candidateStoreBoughtId: null,
    };
  }
  const options = row.options ?? EMPTY_OPTIONS;
  const subRecipeId = row.recipe.id;
  const targetRecipe = recipeMap[subRecipeId];
  const defaultSubId =
    targetRecipe?.defaultSubstituteIngredientId ??
    row.recipe.defaultSubstituteIngredientId ??
    null;
  const defaultSubName =
    targetRecipe?.defaultSubstituteIngredientName ??
    row.recipe.defaultSubstituteIngredientName ??
    null;
  const defaultOptionIdx = defaultSubId
    ? options.findIndex(
        (opt) =>
          opt.type === "ingredient" && opt.ingredient.id === defaultSubId,
      )
    : -1;
  const firstIngredientOption = options.find(
    (opt): opt is Extract<(typeof options)[number], { type: "ingredient" }> =>
      opt.type === "ingredient",
  );
  const candidateStoreBoughtId =
    !resolved.excluded && resolved.kind === "ingredient"
      ? resolved.targetId
      : (firstIngredientOption?.ingredient.id ?? null);
  return {
    subRecipeId,
    defaultSubId,
    defaultSubName,
    defaultOptionIdx,
    hasSyntheticDefaultChip: Boolean(defaultSubId && defaultOptionIdx < 0),
    candidateStoreBoughtId,
  };
}

function buildOptionChips(
  row: ChoiceLineRow,
  resolved: ResolvedLineChoice,
  subDefault: SubRecipeDefaultInfo,
  applyLinePatch: (
    patch: RecipeLineDecisionPatch,
    forceSingle?: boolean,
  ) => void,
): OptionChip[] {
  const options = row.options ?? EMPTY_OPTIONS;
  const chips: OptionChip[] = [];
  const primaryLabel =
    row.type === "ingredient" ? row.ingredient.name : row.recipe.name;
  const primaryEntity = row.type;
  const primaryId =
    row.type === "ingredient" ? row.ingredient.id : row.recipe.id;

  chips.push({
    key: "primary",
    entity: primaryEntity,
    id: primaryId,
    label: primaryLabel,
    isActive: !resolved.excluded && resolved.activeOptionIndex === 0,
    isDefaultBadge: false,
    onSelect: () => {
      applyLinePatch({
        optionIndex:
          subDefault.subRecipeId && subDefault.defaultSubId ? 0 : undefined,
        substituteIngredientId: undefined,
        subRecipeMode: undefined,
      });
    },
  });

  options.forEach((opt, index) => {
    const optionIndex = index + 1;
    const label =
      opt.type === "ingredient" ? opt.ingredient.name : opt.recipe.name;
    const optId = opt.type === "ingredient" ? opt.ingredient.id : opt.recipe.id;
    const isActive =
      !resolved.excluded && resolved.activeOptionIndex === optionIndex;
    chips.push({
      key: opt.id ?? `opt-${optionIndex}`,
      entity: opt.type,
      id: optId,
      label,
      isActive,
      isDefaultBadge: isActive && resolved.decisionSource === "recipe_default",
      onSelect: () => {
        applyLinePatch(
          {
            optionIndex:
              subDefault.subRecipeId && subDefault.defaultOptionIdx === index
                ? undefined
                : optionIndex,
            substituteIngredientId: undefined,
            subRecipeMode: undefined,
          },
          true,
        );
      },
    });
  });

  if (subDefault.hasSyntheticDefaultChip && subDefault.defaultSubId) {
    const isActive =
      !resolved.excluded &&
      resolved.decisionSource === "recipe_default" &&
      resolved.activeOptionIndex === null;
    chips.push({
      key: `default-${subDefault.defaultSubId}`,
      entity: "ingredient",
      id: subDefault.defaultSubId,
      label: subDefault.defaultSubName ?? "store-bought",
      isActive,
      isDefaultBadge: isActive,
      onSelect: () => {
        applyLinePatch({
          optionIndex: undefined,
          substituteIngredientId: undefined,
          subRecipeMode: undefined,
        });
      },
    });
  }

  return chips;
}

function LineDefaultActionsMenu({
  label,
  ownerRecipeId,
  lineId,
  activeOptionIndex,
  excluded,
  subDefault,
  isMutating,
  occurrenceCount,
  singleOnly,
  onToggleSingleOnly,
  onPromoteOption,
  onSetSubRecipeDefault,
}: {
  label: string;
  ownerRecipeId?: RecipeShortcode;
  lineId: string;
  activeOptionIndex: number | null;
  excluded: boolean;
  subDefault: SubRecipeDefaultInfo;
  isMutating: boolean;
  occurrenceCount?: number;
  singleOnly?: boolean;
  onToggleSingleOnly?: () => void;
  onPromoteOption?: (
    ownerRecipeId: RecipeShortcode,
    lineId: string,
    optionIndex: number,
  ) => void;
  onSetSubRecipeDefault?: (
    subRecipeId: RecipeShortcode,
    ingredientId: IngredientShortcode | null,
  ) => void;
}) {
  const canToggleScope = Boolean(
    onToggleSingleOnly && occurrenceCount != null && occurrenceCount > 1,
  );
  const canPromote =
    Boolean(ownerRecipeId && onPromoteOption) &&
    !excluded &&
    activeOptionIndex != null &&
    activeOptionIndex > 0;
  const canAlwaysStoreBought =
    Boolean(onSetSubRecipeDefault) &&
    subDefault.subRecipeId !== null &&
    subDefault.candidateStoreBoughtId !== null &&
    subDefault.candidateStoreBoughtId !== subDefault.defaultSubId;
  const canClearStoreBought =
    Boolean(onSetSubRecipeDefault) &&
    subDefault.subRecipeId !== null &&
    subDefault.defaultSubId !== null;

  if (
    !canToggleScope &&
    !canPromote &&
    !canAlwaysStoreBought &&
    !canClearStoreBought
  )
    return null;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        type="button"
        disabled={isMutating}
        aria-label={`Line options for ${label}`}
        title={
          singleOnly
            ? "Changes apply to this line only — open menu to change scope or defaults"
            : "Line options and defaults"
        }
        className={cn(
          "inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded transition-opacity hover:bg-well hover:opacity-100",
          singleOnly
            ? "bg-primary/10 text-primary opacity-100"
            : "text-muted-foreground opacity-70 hover:text-foreground",
        )}
      >
        <MoreIcon className="size-3.5" weight="bold" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {canToggleScope && onToggleSingleOnly && (
          <DropdownMenuItem onClick={onToggleSingleOnly}>
            <span className="flex items-center gap-1.5">
              {singleOnly && <CheckIcon className="size-3 text-primary" />}
              {singleOnly
                ? `This line only (switch to all ${occurrenceCount})`
                : `Apply to this line only (${occurrenceCount} occurrences)`}
            </span>
          </DropdownMenuItem>
        )}
        {canPromote && ownerRecipeId && activeOptionIndex != null && (
          <DropdownMenuItem
            disabled={isMutating}
            onClick={() =>
              onPromoteOption?.(ownerRecipeId, lineId, activeOptionIndex)
            }
          >
            Set as recipe default
          </DropdownMenuItem>
        )}
        {canAlwaysStoreBought &&
          subDefault.subRecipeId &&
          subDefault.candidateStoreBoughtId && (
            <DropdownMenuItem
              disabled={isMutating}
              onClick={() =>
                onSetSubRecipeDefault?.(
                  subDefault.subRecipeId!,
                  subDefault.candidateStoreBoughtId,
                )
              }
            >
              Default to store-bought everywhere
            </DropdownMenuItem>
          )}
        {canClearStoreBought && subDefault.subRecipeId && (
          <DropdownMenuItem
            disabled={isMutating}
            onClick={() =>
              onSetSubRecipeDefault?.(subDefault.subRecipeId!, null)
            }
          >
            Clear store-bought default
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export interface RecipeLineChoiceControlsProps {
  row: ChoiceLineRow;
  linePath: string;
  ownerRecipeId?: RecipeShortcode;
  resolved: ResolvedLineChoice;
  rootRecipe?: DecisionRecipeGraph;
  recipeMap: Readonly<Record<string, DecisionRecipeGraph>>;
  decisions?: RecipeDecisions;
  onDecisionsChange?: (next: RecipeDecisions) => void;
  onPromoteOption?: (
    ownerRecipeId: RecipeShortcode,
    lineId: string,
    optionIndex: number,
  ) => void;
  onSetSubRecipeDefault?: (
    subRecipeId: RecipeShortcode,
    ingredientId: IngredientShortcode | null,
  ) => void;
  isMutating?: boolean;
  /** Renders the default name/link when there are no option chips to show. */
  renderPrimaryName: () => ReactNode;
}

/**
 * Shared inline decision controls for a recipe ingredient line (used by both
 * the Standard table and the Prep Sheet). Keeps single-option required
 * ingredient lines completely clutter-free.
 */
export function RecipeLineChoiceControls({
  row,
  linePath,
  ownerRecipeId,
  resolved,
  rootRecipe,
  recipeMap,
  decisions = EMPTY_DECISIONS,
  onDecisionsChange,
  onPromoteOption,
  onSetSubRecipeDefault,
  isMutating = false,
  renderPrimaryName,
}: RecipeLineChoiceControlsProps) {
  const [singleOnly, setSingleOnly] = useState(false);

  const subDefault = resolveSubRecipeDefaultInfo(row, resolved, recipeMap);
  const subRecipeId = subDefault.subRecipeId;

  const subRecipePaths = useMemo(() => {
    if (!subRecipeId || !rootRecipe) return [linePath];
    const found = collectSubRecipeLinePaths(
      rootRecipe,
      recipeMap,
      subRecipeId,
      decisions,
    );
    return found.length > 0 ? found : [linePath];
    // oxlint-disable-next-line react/preserve-manual-memoization -- React Compiler assumes buildOptionChips may mutate subDefault (source of subRecipeId); it only reads it.
  }, [subRecipeId, rootRecipe, recipeMap, decisions, linePath]);

  const hasOptionChips =
    (row.options?.length ?? 0) > 0 || subDefault.hasSyntheticDefaultChip;
  const isOptional = row.optional === true;
  const canMarkAlreadyMade =
    Boolean(onDecisionsChange) &&
    !resolved.excluded &&
    resolved.kind === "recipe";

  // Single-option required ingredient line: zero clutter.
  if (
    !hasOptionChips &&
    !isOptional &&
    !canMarkAlreadyMade &&
    !resolved.excluded
  ) {
    return (
      <span className="inline">
        {renderPrimaryName()}
        <IngredientModifier modifier={resolved.modifier} />
      </span>
    );
  }

  const applyLinePatch = (
    patch: RecipeLineDecisionPatch,
    forceSingle = false,
  ) => {
    if (!onDecisionsChange) return;
    const scope =
      !forceSingle && subRecipeId !== null && !singleOnly ? "all" : "single";
    onDecisionsChange(
      applySubRecipeDecision(decisions, subRecipePaths, linePath, patch, scope),
    );
  };

  const chips =
    hasOptionChips && onDecisionsChange
      ? buildOptionChips(row, resolved, subDefault, applyLinePatch)
      : [];
  const hasMixedChipKinds = new Set(chips.map((chip) => chip.entity)).size > 1;
  const hasMultipleOccurrences =
    subRecipeId !== null && subRecipePaths.length > 1;
  const isOnHand = resolved.subRecipeMode === "on_hand";

  return (
    <span
      className={cn(
        "inline-flex max-w-full flex-nowrap items-center gap-x-1.5 align-baseline",
        resolved.excluded && "opacity-55",
      )}
    >
      {isOptional && onDecisionsChange && (
        <input
          type="checkbox"
          checked={!resolved.excluded}
          onChange={(event) =>
            applyLinePatch(
              { excluded: event.target.checked ? false : undefined },
              true,
            )
          }
          aria-label={`Include optional ${resolved.name}`}
          title={
            resolved.excluded
              ? "Excluded (optional) — check to include"
              : "Optional — uncheck to exclude"
          }
          className="size-3.5 shrink-0 cursor-pointer accent-primary"
        />
      )}

      {chips.length > 0 ? (
        <span
          className={cn(
            "inline-flex min-w-36 flex-nowrap items-center gap-1 overflow-hidden",
            resolved.excluded && "line-through",
          )}
        >
          {chips.map((chip, index) => (
            <span
              key={chip.key}
              className="inline-flex min-w-0 items-center gap-1"
            >
              {index > 0 && (
                <span className="shrink-0 text-2xs text-muted-foreground">
                  or
                </span>
              )}
              <SelectableEntityChip
                entity={chip.entity}
                id={chip.id}
                name={chip.label}
                selected={chip.isActive}
                showTypeCode={hasMixedChipKinds}
                badge={chip.isDefaultBadge ? "default" : null}
                onSelect={chip.onSelect}
              />
            </span>
          ))}
        </span>
      ) : (
        <span
          className={cn(
            "min-w-0 truncate",
            resolved.excluded && "line-through",
          )}
        >
          {renderPrimaryName()}
        </span>
      )}

      <IngredientModifier
        modifier={resolved.modifier}
        className={cn(resolved.excluded && "line-through")}
      />

      {isOptional && (
        <span className="font-mono text-2xs text-muted-foreground">
          {resolved.excluded ? "skipped" : "optional"}
        </span>
      )}

      {canMarkAlreadyMade && (
        <button
          type="button"
          onClick={() =>
            applyLinePatch({ subRecipeMode: isOnHand ? undefined : "on_hand" })
          }
          aria-pressed={isOnHand}
          title={
            isOnHand
              ? "Marked as already made — sub-recipe ingredients skipped on prep & shopping"
              : "Mark this sub-recipe as already made on hand"
          }
          className={cn(
            "inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded border px-1.5 py-0.5 font-mono text-2xs leading-tight whitespace-nowrap transition-colors",
            isOnHand
              ? "border-positive/50 bg-positive/10 text-positive"
              : "border-border/70 text-muted-foreground hover:border-foreground/40 hover:text-foreground",
          )}
        >
          {isOnHand && <CheckIcon className="size-2.5" />}
          Already made
        </button>
      )}

      <LineDefaultActionsMenu
        label={resolved.name}
        ownerRecipeId={ownerRecipeId}
        lineId={row.id}
        activeOptionIndex={resolved.activeOptionIndex}
        excluded={resolved.excluded}
        subDefault={subDefault}
        isMutating={isMutating}
        occurrenceCount={
          hasMultipleOccurrences &&
          onDecisionsChange &&
          (hasOptionChips || canMarkAlreadyMade)
            ? subRecipePaths.length
            : undefined
        }
        singleOnly={singleOnly}
        onToggleSingleOnly={
          hasMultipleOccurrences &&
          onDecisionsChange &&
          (hasOptionChips || canMarkAlreadyMade)
            ? () => setSingleOnly((current) => !current)
            : undefined
        }
        onPromoteOption={onPromoteOption}
        onSetSubRecipeDefault={onSetSubRecipeDefault}
      />
    </span>
  );
}
