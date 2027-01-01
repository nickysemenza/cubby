import type { ListSlotId } from "@cubby/schemas/entity-manifest";
import { Suspense } from "react";

import LocationTreeView from "~/domains/inventory/ui/location-tree-view";
import { LocationGallery } from "~/domains/location/ui/location-gallery";
import { LocationHierarchyView } from "~/domains/product-category/ui/hierarchy-view";
import type { ListSlotComponent } from "~/entity/entity-list/list-slot-types";
import { Stack } from "~/ui/surfaces/stack";

const LocationGallerySlot: ListSlotComponent = () => (
  <Suspense>
    <LocationGallery />
  </Suspense>
);

/** The hierarchy (tree + sunburst), then the inventory tree list. */
const LocationVisualizationsSlot: ListSlotComponent = () => (
  <Stack gap="md">
    <LocationHierarchyView />
    <LocationTreeView />
  </Stack>
);

export const locationListSlots = {
  gallery: LocationGallerySlot,
  visualizations: LocationVisualizationsSlot,
} satisfies Record<ListSlotId<"location">, ListSlotComponent>;
