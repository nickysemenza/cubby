import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { deleteUnusedIngredientsInput } from "@cubby/schemas/problems";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import type { z } from "zod";

import { aiCallOwner } from "~/server/ai/policy/call-owner";
import { deleteStoredObjects } from "~/server/clients/s3";
import {
  runAfterCommit,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { loadProblemWorkflowHooks } from "~/server/entity-kernel/plugins";
import { findIngredientsWithUnusedAliases } from "~/server/generic/problems/repo/detectors-ingredient";
import { findLinkedProductIds } from "~/server/generic/problems/repo/detectors-product";
import { findStaleIngredientParses } from "~/server/generic/problems/repo/reparse";
import {
  pruneUnusedIngredientAliasesBatch,
  reparseStaleIngredientParsesBatch,
} from "~/server/generic/problems/service/problems.service";
import { resolveAllOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { streamCoordinator } from "~/server/lib/bulk-stream";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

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
  const { deleteIngredients, deleteProducts } =
    await loadProblemWorkflowHooks();
  const shortcodes = input.ingredientIds.map((id) =>
    parseShortcodeFor("ingredient", id),
  );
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

export function reparseStaleWorkflow(
  context: ProblemsWorkflowContext,
  _input?: undefined,
  signal: AbortSignal = new AbortController().signal,
) {
  const parseLines = (rawLines: readonly string[]) =>
    context.services.parseIngredientLinesHybrid(rawLines, {
      ai: {
        db: context.db,
        ...aiCallOwner(context.actorContext),
        operation: "problems.reparseStale",
        interactive: false,
      },
    });
  return streamCoordinator({
    signal,
    select: () => findStaleIngredientParses(context.db, { parseLines, signal }),
    total: (selection) => selection.length,
    commit: async (selection) => {
      const updated = await reparseStaleIngredientParsesBatch(
        context.db,
        selection,
        { parseLines },
      );
      await context.services.recipeCosting.dispatchRecompute(
        updated.recipesAffected,
        { source: "problems.reparseStale" },
      );
      return {
        updated: updated.updated,
        recipesAffected: updated.recipesAffected.length,
      };
    },
  });
}

export function pruneAllUnusedAliasesWorkflow(
  context: ProblemsWorkflowContext,
  _input?: undefined,
  signal: AbortSignal = new AbortController().signal,
) {
  return streamCoordinator({
    signal,
    select: () => findIngredientsWithUnusedAliases(context.db),
    total: (selection) => selection.length,
    commit: (selection) =>
      pruneUnusedIngredientAliasesBatch(context.db, selection),
  });
}
