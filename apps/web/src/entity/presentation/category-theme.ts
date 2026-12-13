import { getFeatureColor } from "@cubby/shared";

import type { Icon } from "~/ui/icon";
import { ApparelIcon } from "~/ui/icons/apparel.gen";
import { BooksIcon } from "~/ui/icons/books.gen";
import { ElectronicsIcon } from "~/ui/icons/electronics.gen";
import { FoodIcon } from "~/ui/icons/food.gen";
import { HardwareIcon } from "~/ui/icons/hardware.gen";
import { HouseholdIcon } from "~/ui/icons/household.gen";
import { SoftwareIcon } from "~/ui/icons/software.gen";
import { StorageIcon } from "~/ui/icons/storage.gen";
import { SuppliesIcon } from "~/ui/icons/supplies.gen";
import { ToolAccessoriesIcon } from "~/ui/icons/tool-accessories.gen";
import { ToolConsumablesIcon } from "~/ui/icons/tool-consumables.gen";
import { ToolsIcon } from "~/ui/icons/tools.gen";

export { getFeatureColor };

const featureIcons = {
  food: FoodIcon,
  tools: ToolsIcon,
  "tool-consumables": ToolConsumablesIcon,
  "tool-accessories": ToolAccessoriesIcon,
  storage: StorageIcon,
  hardware: HardwareIcon,
  electronics: ElectronicsIcon,
  software: SoftwareIcon,
  books: BooksIcon,
  household: HouseholdIcon,
  supplies: SuppliesIcon,
  apparel: ApparelIcon,
} satisfies Record<string, Icon>;

/**
 * Get the icon component for a product category
 */
export const getCategoryIcon = (feature: string | null | undefined): Icon =>
  Object.entries(featureIcons).find(([key]) => key === feature)?.[1] ??
  SoftwareIcon;
