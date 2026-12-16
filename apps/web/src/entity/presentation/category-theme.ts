import type { ProductCategoryFeature } from "@cubby/schemas/product-category-fields";
import { getFeatureColor } from "@cubby/schemas/values/category-theme";

import { CATEGORY_ICONS } from "~/entity/generated/category-icons.gen";
import type { Icon } from "~/ui/icon";
import { SoftwareIcon } from "~/ui/icons/software.gen";

export { getFeatureColor };

/** Own keys only, so `constructor` and other prototype names stay unknown. */
const isCategoryFeature = (value: string): value is ProductCategoryFeature =>
  Object.hasOwn(CATEGORY_ICONS, value);

/**
 * The icon for a product category feature, from the schema's option glyphs
 * (`CATEGORY_ICONS`); an unknown or missing feature draws Software.
 */
export const getCategoryIcon = (feature: string | null | undefined): Icon =>
  feature != null && isCategoryFeature(feature)
    ? CATEGORY_ICONS[feature]
    : SoftwareIcon;
