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
import { ClearIcon } from "~/ui/icons/clear.gen";
import { FocusIcon } from "~/ui/icons/focus.gen";
import { MoreIcon } from "~/ui/icons/more.gen";
import { PrimaryIcon } from "~/ui/icons/primary.gen";
import { PurchasesIcon } from "~/ui/icons/purchases.gen";
import { Checkbox } from "~/ui/primitives/checkbox";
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
  syntheticDefaultId: IngredientShortcode | null;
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
      syntheticDefaultId: null,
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
    syntheticDefaultId: defaultOptionIdx < 0 ? defaultSubId : null,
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

  if (subDefault.syntheticDefaultId) {
    const isActive =
      !resolved.excluded &&
      resolved.decisionSource === "recipe_default" &&
      resolved.activeOptionIndex === null;
    chips.push({
      key: `default-${subDefault.syntheticDefaultId}`,
      entity: "ingredient",
      id: subDefault.syntheticDefaultId,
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
  const toggleScopeAction =
    onToggleSingleOnly && occurrenceCount != null && occurrenceCount > 1
      ? {
          onClick: onToggleSingleOnly,
          label: singleOnly
            ? `This line only (switch to all ${occurrenceCount})`
            : `Apply to this line only (${occurrenceCount} occurrences)`,
        }
      : null;
  const promoteAction =
    ownerRecipeId &&
    onPromoteOption &&
    !excluded &&
    activeOptionIndex != null &&
    activeOptionIndex > 0
      ? () => onPromoteOption(ownerRecipeId, lineId, activeOptionIndex)
      : null;
  const { subRecipeId, candidateStoreBoughtId, defaultSubId } = subDefault;
  const alwaysStoreBoughtAction =
    onSetSubRecipeDefault &&
    subRecipeId !== null &&
    candidateStoreBoughtId !== null &&
    candidateStoreBoughtId !== defaultSubId
      ? () => onSetSubRecipeDefault(subRecipeId, candidateStoreBoughtId)
      : null;
  const clearStoreBoughtAction =
    onSetSubRecipeDefault && subRecipeId !== null && defaultSubId !== null
      ? () => onSetSubRecipeDefault(subRecipeId, null)
      : null;

  if (
    !toggleScopeAction &&
    !promoteAction &&
    !alwaysStoreBoughtAction &&
    !clearStoreBoughtAction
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
          "relative inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-chip transition-colors duration-(--brand-motion-fast) ease-cozy focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none [@media(hover:hover)_and_(pointer:fine)]:hover:bg-well [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-3",
          singleOnly
            ? "bg-primary/10 text-primary"
            : "text-muted-foreground [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground",
        )}
      >
        <MoreIcon className="size-3.5" weight="bold" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {toggleScopeAction && (
          <DropdownMenuItem onClick={toggleScopeAction.onClick}>
            {singleOnly ? (
              <CheckIcon aria-hidden className="text-primary" />
            ) : (
              <FocusIcon aria-hidden />
            )}
            {toggleScopeAction.label}
          </DropdownMenuItem>
        )}
        {promoteAction && (
          <DropdownMenuItem disabled={isMutating} onClick={promoteAction}>
            <PrimaryIcon aria-hidden />
            Set as recipe default
          </DropdownMenuItem>
        )}
        {alwaysStoreBoughtAction && (
          <DropdownMenuItem
            disabled={isMutating}
            onClick={alwaysStoreBoughtAction}
          >
            <PurchasesIcon aria-hidden />
            Default to store-bought everywhere
          </DropdownMenuItem>
        )}
        {clearStoreBoughtAction && (
          <DropdownMenuItem
            disabled={isMutating}
            onClick={clearStoreBoughtAction}
          >
            <ClearIcon aria-hidden />
            Clear store-bought default
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

interface RecipeLineChoiceControlsProps {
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
    (row.options?.length ?? 0) > 0 || subDefault.syntheticDefaultId != null;
  const isOptional = row.optional === true;
  const canMarkAlreadyMade =
    Boolean(onDecisionsChange) &&
    !resolved.excluded &&
    resolved.kind === "recipe";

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
  const canToggleScope =
    subRecipeId !== null &&
    subRecipePaths.length > 1 &&
    onDecisionsChange != null &&
    (hasOptionChips || canMarkAlreadyMade);
  const isOnHand = resolved.subRecipeMode === "on_hand";

  return (
    <span
      className={cn(
        "inline-flex max-w-full flex-wrap items-center gap-x-1.5 gap-y-1 align-baseline",
        resolved.excluded && "text-muted-foreground",
      )}
    >
      {isOptional && onDecisionsChange && (
        <Checkbox
          checked={!resolved.excluded}
          onCheckedChange={(checked) =>
            applyLinePatch({ excluded: checked ? false : undefined }, true)
          }
          aria-label={`Include optional ${resolved.name}`}
          title={
            resolved.excluded
              ? "Excluded (optional) — check to include"
              : "Optional — uncheck to exclude"
          }
          className="shrink-0"
        />
      )}

      {chips.length > 0 ? (
        <span
          className={cn(
            "inline-flex flex-wrap items-center gap-1",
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
        occurrenceCount={canToggleScope ? subRecipePaths.length : undefined}
        singleOnly={singleOnly}
        onToggleSingleOnly={
          canToggleScope
            ? () => setSingleOnly((current) => !current)
            : undefined
        }
        onPromoteOption={onPromoteOption}
        onSetSubRecipeDefault={onSetSubRecipeDefault}
      />
    </span>
  );
}
