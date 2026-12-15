import type { ActorContext } from "@cubby/schemas/context";
import type { RecipeId } from "@cubby/schemas/identifiers";
import { PDF_CONTENT_TYPE } from "@cubby/schemas/image";
import type { RecipeSaveAsVariantInput } from "@cubby/schemas/recipe";
import { and, eq, inArray, isNull, ne, or } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityAttachment, recipe } from "~/server/db/schema";
import { withStagedUploads } from "~/server/domains/image/repo/staged-upload-promotion";
import type { RecipeProvenance } from "~/server/domains/recipe/repo/source";
import { createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  createRecipeReturningId,
  duplicateProvenance,
  readRecipeById,
} from "./crud";

const MAX_NAME_ATTEMPTS = 50;

/**
 * A variant saved without renaming would hit the live-name index its source
 * already holds, so it takes the first free "(variant)" suffix. Any other name
 * is the caller's own and is stored as typed.
 */
async function variantName(
  db: Database,
  name: string,
  sourceName: string,
  provenance: RecipeProvenance | undefined,
): Promise<string> {
  if (name.trim().toLowerCase() !== sourceName.trim().toLowerCase())
    return name;
  const candidates = Array.from({ length: MAX_NAME_ATTEMPTS }, (_, index) =>
    index === 0
      ? `${sourceName} (variant)`
      : `${sourceName} (variant ${index + 1})`,
  );
  const cookbookId =
    provenance?.sourceType === "Book" ? (provenance.cookbookId ?? null) : null;
  const taken = new Set(
    (
      await getDb(db)
        .select({ name: recipe.name })
        .from(recipe)
        .where(
          and(
            inArray(recipe.name, candidates),
            notDeleted(recipe),
            cookbookId
              ? eq(recipe.cookbookId, cookbookId)
              : or(isNull(recipe.sourceType), ne(recipe.sourceType, "Book")),
          ),
        )
    ).map((row) => row.name),
  );
  const free = candidates.find((candidate) => !taken.has(candidate));
  if (!free)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Give this variant of ${sourceName} its own name.`,
    );
  return free;
}

/**
 * Save edited recipe content as a new recipe forked from its source, which
 * stays untouched. Content comes only from the caller, so unsaved form edits
 * are never mixed with stored lines. The source lends its cover image and its
 * provenance, unless the caller names a different source URL.
 */
export async function saveRecipeAsVariant(
  db: Database,
  input: RecipeSaveAsVariantInput,
  actor: ActorContext,
): Promise<{ id: RecipeId; shortcode: string }> {
  const sourceId = await resolveOrThrow(db, "recipe", input.sourceRecipeId);
  const source = await readRecipeById(db, sourceId);
  if (!source)
    throw createAppError(
      "RECIPE_NOT_FOUND",
      `Recipe ${input.sourceRecipeId} not found`,
    );
  const url = input.recipe.meta?.url;
  const provenance =
    input.cloneSourceImage && (!url || url === source.meta?.url)
      ? await duplicateProvenance(db, source)
      : undefined;
  const cover = input.cloneSourceImage
    ? source.images.find((image) => image.contentType !== PDF_CONTENT_TYPE)
    : undefined;
  const uploads = input.recipe.pendingImageIds ?? [];

  return withStagedUploads(
    db,
    uploads,
    { entityKind: "recipe", folder: "recipe" },
    (adopt) =>
      withTransactionDatabase(db, async (txDb) => {
        await adopt(txDb);
        return createRecipeReturningId(
          txDb,
          {
            ...input.recipe,
            name: await variantName(
              txDb,
              input.recipe.name,
              source.name,
              provenance,
            ),
            forkedFromRecipeId: input.sourceRecipeId,
          },
          actor,
          provenance,
          async (tx, variantId) => {
            if (!cover) return;
            // Two recipes may share one Image row: its lifetime follows its
            // attachments, so nothing is copied. New uploads stay in front.
            await tx.insert(entityAttachment).values({
              entityId: variantId,
              entityKind: "recipe",
              role: "attachment",
              imageId: await resolveOrThrow(tx, "image", cover.id),
              sortOrder: uploads.length,
            });
          },
        );
      }),
  );
}
