import type { ComponentProps, ComponentType } from "react";

import type { WorkActionTable } from "~/entity/work-queue/work-actions";
import type { EntityPhotosSection } from "~/features/image/entity-photos-section";

/**
 * Cross-entity feature fills that belong to the shared entity platform rather
 * than one entity's lazy `EntityWebPlugin<E>`. Per-entity slots, renderers,
 * actions, editor fields, and summaries live in `features/<entity>/plugin.tsx`
 * and load on demand via `entity/plugin-registry.ts`.
 */
export interface FeatureRegistry {
  /** What performs each work source's declared row and group actions. */
  workActions: WorkActionTable;
  /** Shared gallery section rendered on any gallery entity's detail page. */
  EntityPhotosSection: ComponentType<
    ComponentProps<typeof EntityPhotosSection>
  >;
}

let installed: FeatureRegistry | undefined;

/** Called once by `features/registry.tsx`'s installer at app start. */
export function installFeatureRegistry(registry: FeatureRegistry): void {
  installed = registry;
}

export function featureRegistry(): FeatureRegistry {
  if (installed === undefined) {
    throw new Error(
      "The feature registry is not installed: the rendering route chunk must call `installFeatures()` from `~/features/registry` first (see `routes/_authenticated.tsx`).",
    );
  }
  return installed;
}
