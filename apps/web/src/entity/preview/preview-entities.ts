import type { Entity } from "@cubby/schemas/entity";
import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";

/** The typed compact-preview capability roster, shared by every inspector. */
export const hoverPreviewEntities = [
  "recipe",
  "ingredient",
  "product",
  "usda-food",
  "cookbook",
  "location",
  "inventory",
  "meal",
  "project",
  "task",
  "expense",
  "purchase",
  "vendor",
  "financialAccount",
  "financialTransaction",
  "image",
  "planting",
  "gardenEntry",
] as const satisfies readonly BrowserRoutedEntity[];

export type HoverPreviewEntity = (typeof hoverPreviewEntities)[number];

const hoverPreviewEntitySet = new Set<Entity>(hoverPreviewEntities);

export function isHoverPreviewEntity(
  entity: Entity,
): entity is HoverPreviewEntity {
  return hoverPreviewEntitySet.has(entity);
}
