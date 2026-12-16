import type { ArchiveImageRef, CookbookRecipe } from "@cubby/schemas/cookbook";

/**
 * The primary display photo a recipe item previews on its card: its FIRST
 * classified photo, which the crate documents as the hero dish shot.
 */
export const heroPhoto = (
  item: CookbookRecipe | undefined,
): ArchiveImageRef | undefined => item?.photos[0];

/**
 * All classified photos belonging to a recipe (hero dish photo first, followed
 * by any additional dish and step photos), deduplicated by archive path while
 * preserving order.
 */
export const recipePhotos = (
  item: CookbookRecipe | undefined,
): readonly ArchiveImageRef[] => {
  if (!item?.photos.length) return [];
  const seen = new Set<string>();
  const unique: ArchiveImageRef[] = [];
  for (const photo of item.photos) {
    if (seen.has(photo.path)) continue;
    seen.add(photo.path);
    unique.push(photo);
  }
  return unique;
};

/**
 * Of the given tree item ids, the ones whose recipe has at least one photo to
 * read out of the cookbook archive. Ids, not positions: re-extracting a book
 * keeps item ids stable but not array order, and a photo attached to the wrong
 * recipe is worse than no photo at all.
 */
export const selectedPhotoItemIds = (
  recipesById: ReadonlyMap<string, CookbookRecipe>,
  ids: readonly string[],
): string[] => ids.filter((id) => recipePhotos(recipesById.get(id)).length > 0);
