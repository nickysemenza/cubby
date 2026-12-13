import {
  fieldEnvelopeFor,
  fieldValueOf,
  type ReadableFieldEnvelope,
} from "@cubby/schemas/field-envelope";
import { productCategoryFeature } from "@cubby/schemas/product-category-fields";
import { getLocationTypeColor, type LocationType } from "@cubby/shared";

import type { Icon } from "~/ui/icon";
import { AreaIcon } from "~/ui/icons/area.gen";
import { BagIcon } from "~/ui/icons/bag.gen";
import { BedIcon } from "~/ui/icons/bed.gen";
import { CabinetIcon } from "~/ui/icons/cabinet.gen";
import { DrawerIcon } from "~/ui/icons/drawer.gen";
import { FurnitureIcon } from "~/ui/icons/furniture.gen";
import { HouseIcon } from "~/ui/icons/house.gen";
import { PlanterIcon } from "~/ui/icons/planter.gen";
import { PurchaseIcon } from "~/ui/icons/purchase.gen";
import { ShelfIcon } from "~/ui/icons/shelf.gen";
import { TableIcon } from "~/ui/icons/table.gen";

import { getCategoryIcon } from "./category-theme";

export { getLocationTypeColor };

/**
 * Location type color groups - color families with within-group variation
 * Groups provide visual recognition, variations provide individual distinction
 */
type LocationTypeGroup = "spaces" | "surfaces" | "storage" | "containers";

/** Groups that get physical QR code labels */
const QR_LABEL_GROUPS: ReadonlySet<LocationTypeGroup> = new Set([
  "surfaces",
  "storage",
  "containers",
]);

/**
 * Whether a location supports QR code labels.
 * Surfaces, storage, and containers get labels — spaces don't.
 *
 * `furniture` (an instance of a Product) is by definition a physical vessel
 * you can stick a label on, so it always qualifies; so does a type-less hint.
 */
export const typeSupportsQrCode = (type: LocationType | null): boolean =>
  type === null || QR_LABEL_GROUPS.has(typeToGroup[type]);

const typeToGroup = {
  // Spaces - large areas (warm brown family)
  house: "spaces",
  room: "spaces",
  area: "spaces",
  // Surfaces - work/display areas (lime green family)
  table: "surfaces",
  cart: "surfaces",
  shelf: "surfaces",
  bed: "surfaces",
  // A Product instance is a portable vessel (the bin, tote or rack itself).
  furniture: "containers",
  // Storage - enclosed/built-in (rose/pink family)
  cabinet: "storage",
  drawer: "storage",
  // Containers - portable (cyan family)
  box: "containers",
  bag: "containers",
  planter: "containers",
} satisfies Record<LocationType, LocationTypeGroup>;

// Exhaustive at construction: a new LocationType without a key here is a compile
// error (replaces the old assertNever default-case guarantee).
const locationIcons = {
  house: HouseIcon,
  room: HouseIcon,
  area: AreaIcon,
  bag: BagIcon,
  shelf: ShelfIcon,
  table: TableIcon,
  drawer: DrawerIcon,
  cart: PurchaseIcon,
  cabinet: CabinetIcon,
  box: CabinetIcon,
  bed: BedIcon,
  planter: PlanterIcon,
  furniture: FurnitureIcon,
} satisfies Record<LocationType, Icon>;

/**
 * Get the icon component for a location type
 */
export const getLocationIcon = (type: LocationType | null): Icon =>
  // safe: complete Record keyed by the enum. `furniture` is an instance of a
  // Product; callers holding that Product should prefer `getLocationGlyph`,
  // which resolves the SKU's category icon instead. Null is a type-less hint
  // (a search hit that carries no type).
  type ? locationIcons[type] : FurnitureIcon;

/**
 * The glyph for a location, resolving identity before form factor.
 *
 * A `furniture` location has no form factor of its own, so its shape comes from the SKU. The
 * product's *category* icon is the right fallback rather than a new column:
 * nine of the sixteen location types already render the same `Box`, so a
 * per-type glyph was never carrying much, while `storage` / `tools` /
 * `household` distinguish the cases that matter.
 */
export const getLocationGlyph = (location: {
  type: LocationType | null;
  product?: {
    fields?: Record<string, ReadableFieldEnvelope>;
  } | null;
}): Icon => {
  if (location.type && location.type !== "furniture")
    return locationIcons[location.type];
  const feature = fieldEnvelopeFor(location.product, "categoryFeature");
  return feature
    ? getCategoryIcon(
        productCategoryFeature.nullable().parse(fieldValueOf(feature)),
      )
    : FurnitureIcon;
};
