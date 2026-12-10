import type { MealRecipeId } from "@cubby/schemas/identifiers";
import type { ShoppingListDecisionNode } from "@cubby/schemas/meal";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { CheckIcon } from "@phosphor-icons/react/dist/csr/Check";
import { cn } from "cn";
import { Fragment, useState } from "react";

import {
  EntityRefLink,
  SelectableEntityChip,
} from "~/entity/components/entity-ref-link";
import { toggleInSet } from "~/lib/toggle-in-set";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { formatAmount } from "./meal-format";
import {
  activeDecisionNodeOption,
  buildDecisionUpdateForExcluded,
  buildDecisionUpdateForOption,
  buildDecisionUpdateForSubRecipeOnHand,
  isDecisionNodeOptionActive,
  siblingSubRecipeLinePaths,
} from "./shopping-model";

function DecisionNodeSubject({
  node,
  siblingPaths,
  scope,
  isPending,
  onUpdateDecisions,
}: {
  node: ShoppingListDecisionNode;
  siblingPaths: readonly string[];
  scope: "all" | "single";
  isPending: boolean;
  onUpdateDecisions: (
    mealRecipeId: MealRecipeId,
    decisions: RecipeDecisions,
  ) => void;
}) {
  const primaryOption = node.options[0] ?? null;
  const primaryAmount = primaryOption?.amount ?? null;

  if (node.options.length > 1) {
    const hasMixedKinds = new Set(node.options.map((opt) => opt.kind)).size > 1;
    return (
      <Row
        align="center"
        gap="xs"
        wrap
        className={cn(node.excluded && "opacity-50")}
      >
        {node.options.map((opt, idx) => {
          const isActive = isDecisionNodeOptionActive(node, opt);
          const amountLabel = opt.amount
            ? formatAmount(opt.amount.value, opt.amount.unit)
            : null;
          return (
            <Fragment key={opt.optionIndex ?? `default-${opt.targetId}`}>
              {idx > 0 && (
                <span className="text-2xs text-muted-foreground">or</span>
              )}
              <SelectableEntityChip
                entity={opt.kind}
                id={opt.targetId}
                name={opt.name}
                selected={isActive}
                disabled={isPending || node.excluded}
                showTypeCode={hasMixedKinds}
                fact={amountLabel}
                badge={
                  isActive && node.decisionSource === "recipe_default"
                    ? "default"
                    : null
                }
                onSelect={() =>
                  onUpdateDecisions(
                    node.mealRecipeId,
                    buildDecisionUpdateForOption(
                      node,
                      opt.optionIndex,
                      siblingPaths,
                      scope,
                    ),
                  )
                }
              />
            </Fragment>
          );
        })}
      </Row>
    );
  }

  const singleEntity = node.subRecipeId
    ? ("recipe" as const)
    : (primaryOption?.kind ?? null);
  const singleId = node.subRecipeId ?? primaryOption?.targetId ?? null;

  return (
    <Row
      align="center"
      gap="xs"
      wrap
      className={cn(node.excluded && "opacity-50")}
    >
      {singleEntity && singleId ? (
        <EntityRefLink
          entity={singleEntity}
          id={singleId}
          name={node.name}
          className={cn(node.excluded && "line-through")}
        />
      ) : (
        <span
          className={cn(
            "font-medium",
            node.excluded && "text-muted-foreground line-through",
          )}
        >
          {node.name}
        </span>
      )}
      {primaryAmount ? (
        <span className="font-mono text-2xs text-muted-foreground tabular-nums">
          ({formatAmount(primaryAmount.value, primaryAmount.unit)})
        </span>
      ) : null}
    </Row>
  );
}

function DecisionNodeRow({
  node,
  allNodes,
  recipeName,
  isPending,
  onlyThisLine,
  onToggleOnlyThisLine,
  onUpdateDecisions,
}: {
  node: ShoppingListDecisionNode;
  allNodes: readonly ShoppingListDecisionNode[];
  recipeName: string;
  isPending: boolean;
  onlyThisLine: boolean;
  onToggleOnlyThisLine: () => void;
  onUpdateDecisions: (
    mealRecipeId: MealRecipeId,
    decisions: RecipeDecisions,
  ) => void;
}) {
  const nodeKey = `${node.mealRecipeId}:${node.linePath}`;
  const siblingPaths = siblingSubRecipeLinePaths(allNodes, node);
  const hasMultipleUses = siblingPaths.length > 1;
  const scope = onlyThisLine ? "single" : "all";
  const isOnHand = node.subRecipeMode === "on_hand";
  const activeOption = activeDecisionNodeOption(node) ?? node.options[0];
  const activeIsSubRecipe =
    !node.excluded &&
    node.subRecipeId !== null &&
    (activeOption ? activeOption.kind === "recipe" : true);

  return (
    <Row
      align="center"
      justify="between"
      gap="sm"
      wrap
      className="rounded-sm bg-well/40 px-2 py-1.5 text-xs"
    >
      <Row align="center" gap="xs" wrap className="min-w-0">
        {node.optional && (
          <Checkbox
            aria-label={`Include ${node.name}`}
            checked={!node.excluded}
            disabled={isPending}
            onCheckedChange={(next) =>
              onUpdateDecisions(
                node.mealRecipeId,
                buildDecisionUpdateForExcluded(node, next !== true),
              )
            }
          />
        )}

        <DecisionNodeSubject
          node={node}
          siblingPaths={siblingPaths}
          scope={scope}
          isPending={isPending}
          onUpdateDecisions={onUpdateDecisions}
        />

        {node.via.length > 0 && (
          <Row
            align="center"
            gap="xs"
            wrap
            className="text-2xs text-muted-foreground"
          >
            <span>via</span>
            {node.via.map((v, idx) => (
              <Fragment key={v.recipeId}>
                {idx > 0 && <span aria-hidden>→</span>}
                <EntityRefLink entity="recipe" id={v.recipeId} name={v.name} />
              </Fragment>
            ))}
          </Row>
        )}

        {node.optional && (
          <span className="text-2xs text-muted-foreground">optional</span>
        )}
      </Row>

      <Row align="center" gap="xs" wrap className="ml-auto">
        {hasMultipleUses && (
          <Row align="center" gap="xs">
            <Checkbox
              id={`only-this-line-${nodeKey}`}
              aria-label={`Only this line for ${node.name}`}
              checked={onlyThisLine}
              disabled={isPending}
              onCheckedChange={onToggleOnlyThisLine}
            />
            <label
              htmlFor={`only-this-line-${nodeKey}`}
              title={`Unchecked applies to all ${siblingPaths.length} uses in ${recipeName}`}
              className="cursor-pointer text-2xs text-muted-foreground select-none"
            >
              Only this line
            </label>
          </Row>
        )}

        {activeIsSubRecipe && (
          <button
            type="button"
            aria-pressed={isOnHand}
            disabled={isPending}
            onClick={() =>
              onUpdateDecisions(
                node.mealRecipeId,
                buildDecisionUpdateForSubRecipeOnHand(
                  node,
                  !isOnHand,
                  siblingPaths,
                  scope,
                ),
              )
            }
            className={cn(
              "inline-flex cursor-pointer items-center gap-1 rounded-sm border px-2 py-0.5 text-2xs font-medium transition-colors disabled:pointer-events-none disabled:opacity-50",
              isOnHand
                ? "border-positive/50 bg-positive/15 text-positive"
                : "border-border bg-sheet text-muted-foreground hover:border-positive/40 hover:bg-positive/10 hover:text-positive",
            )}
          >
            {isOnHand && <CheckIcon className="size-3" />}
            Already made
          </button>
        )}
      </Row>
    </Row>
  );
}

/**
 * Shared per-recipe decision rows (ingredient alternatives, optional toggles,
 * transitive multi-use scope, and sub-recipe "Already made") used by both the
 * Shopping List and Meal Detail recipe rows.
 */
export function RecipeDecisionNodesList({
  nodes,
  allNodes = nodes,
  recipeName,
  isPending = false,
  onUpdateDecisions,
}: {
  nodes: readonly ShoppingListDecisionNode[];
  /** Full node list used to detect sibling occurrences of the same sub-recipe. */
  allNodes?: readonly ShoppingListDecisionNode[];
  recipeName: string;
  isPending?: boolean;
  onUpdateDecisions: (
    mealRecipeId: MealRecipeId,
    decisions: RecipeDecisions,
  ) => void;
}) {
  const [singleLineKeys, setSingleLineKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  if (nodes.length === 0) return null;

  return (
    <Stack gap="xs">
      {nodes.map((node) => {
        const nodeKey = `${node.mealRecipeId}:${node.linePath}`;
        return (
          <DecisionNodeRow
            key={nodeKey}
            node={node}
            allNodes={allNodes}
            recipeName={recipeName}
            isPending={isPending}
            onlyThisLine={singleLineKeys.has(nodeKey)}
            onToggleOnlyThisLine={() =>
              setSingleLineKeys((prev) => toggleInSet(prev, nodeKey))
            }
            onUpdateDecisions={onUpdateDecisions}
          />
        );
      })}
    </Stack>
  );
}
