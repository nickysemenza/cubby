import { lazy } from "react";

import { installFeatureRegistry } from "~/entity/feature-registry";
import type { WorkActionTable } from "~/entity/work-queue/work-actions";

import { named } from "./plugin-helpers";
import { registerFeaturePluginLoader } from "./plugin-loader";

/*
 * Thin cross-entity composition root. Per-entity detail slots, list slots,
 * field renderers, actions, summaries, and editor extensions live in lazy
 * `features/<entity>/plugin.tsx` modules loaded via `plugin-loader.ts` alongside
 * each entity's metadata.
 */

const EntityPhotosSection = lazy(() =>
  named(
    import("~/features/image/entity-photos-section"),
    "EntityPhotosSection",
  ),
);

const openProblemListAction = lazy(() =>
  named(
    import("~/features/work-queue/open-problem-list-action"),
    "OpenProblemListAction",
  ),
);
const duplicateProductMergeAction = lazy(() =>
  named(
    import("~/features/product/product-problem-actions"),
    "DuplicateProductMergeAction",
  ),
);
const orphanedProductDeleteAction = lazy(() =>
  named(
    import("~/features/product/product-problem-actions"),
    "OrphanedProductDeleteAction",
  ),
);
const duplicateVendorMergeAction = lazy(() =>
  named(
    import("~/features/vendor/vendor-problem-actions"),
    "DuplicateVendorMergeAction",
  ),
);
const partialCoverageAction = lazy(() =>
  named(import("~/features/units/coverage-actions"), "PartialCoverageAction"),
);
const islandedMappingsAction = lazy(() =>
  named(import("~/features/units/coverage-actions"), "IslandedMappingsAction"),
);

const workActions: WorkActionTable = {
  sources: {
    "open-list": openProblemListAction,
    "review-order-lines": lazy(() =>
      named(
        import("~/features/purchase/historical-order-review"),
        "HistoricalOrderReviewAction",
      ),
    ),
  },
  problems: {
    duplicateProductIdentities: { merge: duplicateProductMergeAction },
    orphanedProducts: { delete: orphanedProductDeleteAction },
    duplicateVendors: { merge: duplicateVendorMergeAction },
    ingredientsWithPartialCoverage: {
      "repair-coverage": partialCoverageAction,
    },
    productsWithIslandedMappings: { "add-conversion": islandedMappingsAction },
  },
};

/** Installs cross-entity feature fills and registers the lazy entity plugin loader; idempotent. */
let featuresInstalled = false;

export function installFeatures(): void {
  if (featuresInstalled) return;
  featuresInstalled = true;
  registerFeaturePluginLoader();
  installFeatureRegistry({
    workActions,
    EntityPhotosSection,
  });
}
