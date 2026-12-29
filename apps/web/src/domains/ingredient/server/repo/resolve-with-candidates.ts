import {
  parseShortcodeFor,
  type ProductShortcode,
} from "@cubby/schemas/identifiers";
import type { ingredientResolvableNamesInput } from "@cubby/schemas/ingredient";
import type { z } from "zod";

import { findUnlinkedProductCandidates } from "~/domains/ingredient/server/repo/crud";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { executeEntity, resolveEntity } from "~/server/entity-kernel/execute";
import { createAppError } from "~/server/errors/app-error";

type ResolveInput = z.output<typeof ingredientResolvableNamesInput>;

export async function resolveOrCreateIngredients(
  context: EntityKernelContext,
  names: readonly string[],
) {
  if (names.length === 0) return [];
  const { items } = await resolveEntity(context, {
    action: "resolve",
    entity: "ingredient",
    names: [...names],
    create: true,
  });
  return items.map(({ id, name, matched, created, matchValues }) => {
    if (id === null)
      throw new Error("A creating resolve returned no ingredient");
    const [canonicalName = name, ...aliases] = matchValues;
    return {
      name,
      id: parseShortcodeFor("ingredient", id),
      canonicalName,
      aliases,
      matched,
      created,
    };
  });
}

/**
 * The agent-facing `entity.resolve` for ingredients: the plain resolve plus,
 * per ingredient, live Products with no ingredient link that read as its
 * name. `linkProductId` links one such Product to the single resolved
 * ingredient through the normal Product update, so costing staleness and
 * embedding refresh fire exactly as for any other edit; candidates are read
 * after the link, so the linked Product no longer appears.
 */
export async function resolveWithProductCandidatesWorkflow(
  context: EntityKernelContext,
  input: ResolveInput & { linkProductId?: ProductShortcode },
) {
  const nameCount = input.names.filter((name) => name.trim() !== "").length;
  if (input.linkProductId !== undefined && nameCount !== 1)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `linkProductId links one Product to one ingredient: pass exactly one non-blank name (got ${nameCount}).`,
    );
  const resolved = await resolveOrCreateIngredients(context, input.names);
  const [only] = resolved;
  let linkedProduct: { id: ProductShortcode } | undefined;
  if (input.linkProductId !== undefined && only) {
    await executeEntity(
      { ...context, productIngredientLinkOnly: true },
      {
        action: "update",
        entity: "product",
        id: input.linkProductId,
        data: { ingredientId: only.id },
      },
    );
    linkedProduct = { id: input.linkProductId };
  }
  const candidates = await findUnlinkedProductCandidates(
    context.db,
    resolved.map(({ id, canonicalName }) => ({ id, name: canonicalName })),
  );
  return resolved.map((ingredient) => ({
    ...ingredient,
    candidateProducts: candidates.get(ingredient.id) ?? [],
    ...(linkedProduct && { linkedProduct }),
  }));
}
