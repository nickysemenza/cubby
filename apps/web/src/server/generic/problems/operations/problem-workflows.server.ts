import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { deleteUnusedIngredientsInput } from "@cubby/schemas/problems";
import { getErrorMessage } from "@cubby/shared";
import type { z } from "zod";

import { deleteStoredObjects } from "~/server/clients/s3";
import {
  runAfterCommit,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { deleteIngredients } from "~/server/domains/ingredient/repo/deletion";
import { deleteProducts } from "~/server/domains/product/repo/crud";
import { findLinkedProductIds } from "~/server/generic/problems/repo/detectors-product";
import { findAllViewProblemIds } from "~/server/generic/problems/service/problem-views.service";
import {
  selectIngredientsWithUnusedAliases,
  selectStaleIngredientParses,
  pruneUnusedIngredientAliasesBatch,
  reparseStaleIngredientParsesBatch,
} from "~/server/generic/problems/service/problems.service";
import { resolveAllOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";
import { workflow } from "~/server/workflows/runtime/builder";
import {
  bindCoordinatorStream,
  defineCoordinatorStream,
} from "~/server/workflows/runtime/stream";

/**
 * The problem operations with real logic. Plain detector reads live in
 * `problems.server.ts`, which loads the detector graph lazily so the
 * homepage counts read never pays for it; this module is loaded only for the
 * operations below.
 */
export type ProblemsWorkflowContext = Pick<
  AuthenticatedOperationContext,
  "db" | "upcLookupClient" | "usdaClient" | "actorContext" | "services"
>;

export async function deleteUnusedIngredientsWorkflow(
  context: ProblemsWorkflowContext,
  input: z.output<typeof deleteUnusedIngredientsInput>,
) {
  const shortcodes = input.ingredientIds
    ? input.ingredientIds.map((id) => parseShortcodeFor("ingredient", id))
    : input.allFromProblem
      ? (await findAllViewProblemIds(context.db, input.allFromProblem)).map(
          (id) => parseShortcodeFor("ingredient", id),
        )
      : [];
  const entityIds = await resolveAllOrThrow(
    context.db,
    "ingredient",
    shortcodes,
  );
  let deleted = 0;
  const failed: { id: (typeof shortcodes)[number]; reason: string }[] = [];
  for (const [index, id] of entityIds.entries()) {
    try {
      const keys = await withTransactionDatabase(context.db, async (tx) => {
        const linked = input.alsoDeleteProducts
          ? await findLinkedProductIds(tx, id)
          : [];
        const products = linked.length
          ? await deleteProducts(tx, linked, context.actorContext)
          : null;
        const ingredient = await deleteIngredients(
          tx,
          [id],
          context.actorContext,
        );
        return [
          ...(products?.detachedImageKeys ?? []),
          ...ingredient.detachedImageKeys,
        ];
      });
      await runAfterCommit(context.db, () => deleteStoredObjects(keys));
      deleted++;
    } catch (error) {
      failed.push({ id: shortcodes[index]!, reason: getErrorMessage(error) });
    }
  }
  return { deleted, failed };
}

const reparseStaleDefinition = defineCoordinatorStream({
  name: "problems.reparseStale",
  select: workflow<ProblemsWorkflowContext, undefined>(
    "problems.reparseStale.items",
  )
    .call("selected", async ({ context }) =>
      selectStaleIngredientParses(context.db),
    )
    .output(({ selected }) => selected),
  commit: workflow<
    ProblemsWorkflowContext,
    {
      input: undefined;
      selection: Awaited<ReturnType<typeof selectStaleIngredientParses>>;
    }
  >("problems.reparseStale.commit")
    .commit("updated", async ({ context }, { input: { selection } }) =>
      reparseStaleIngredientParsesBatch(context.db, selection),
    )
    .effect("recipes", async ({ context }, { updated }) => {
      await context.services.recipeCosting.dispatchRecompute(
        updated.recipesAffected,
        { source: "problems.reparseStale" },
      );
      return updated;
    })
    .output(({ recipes }) => ({
      updated: recipes.updated,
      recipesAffected: recipes.recipesAffected.length,
    })),
  total: (selection) => selection.length,
});
export const reparseStaleWorkflow = bindCoordinatorStream(
  reparseStaleDefinition,
  (
    context: ProblemsWorkflowContext,
    _input: undefined = undefined,
    signal: AbortSignal = new AbortController().signal,
  ) => ({
    context,
    input: undefined,
    signal,
  }),
);

const pruneAllUnusedAliasesDefinition = defineCoordinatorStream({
  name: "problems.pruneAllUnusedAliases",
  select: workflow<ProblemsWorkflowContext, undefined>(
    "problems.pruneAllUnusedAliases.items",
  )
    .call("selected", async ({ context }) =>
      selectIngredientsWithUnusedAliases(context.db),
    )
    .output(({ selected }) => selected),
  commit: workflow<
    ProblemsWorkflowContext,
    {
      input: undefined;
      selection: Awaited<ReturnType<typeof selectIngredientsWithUnusedAliases>>;
    }
  >("problems.pruneAllUnusedAliases.commit")
    .commit("pruned", async ({ context }, { input: { selection } }) =>
      pruneUnusedIngredientAliasesBatch(context.db, selection),
    )
    .output(({ pruned }) => pruned),
  total: (selection) => selection.length,
});
export const pruneAllUnusedAliasesWorkflow = bindCoordinatorStream(
  pruneAllUnusedAliasesDefinition,
  (
    context: ProblemsWorkflowContext,
    _input: undefined = undefined,
    signal: AbortSignal = new AbortController().signal,
  ) => ({
    context,
    input: undefined,
    signal,
  }),
);
