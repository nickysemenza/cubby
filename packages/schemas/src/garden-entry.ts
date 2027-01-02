import { plantingShortcode } from "./identifiers";
import { oneOrMany } from "./pagination";
import { gardenEntryFilterFields as gardenEntryBaseFilterFields } from "./generated/entity-contracts.gardenEntry.gen";

export const gardenEntryFilterFields = {
  ...gardenEntryBaseFilterFields,
  /**
   * A planting's journal: its own entries plus whole-location entries
   * observed during one of its confirmed location periods.
   */
  journalPlantingId: oneOrMany(plantingShortcode).optional(),
};
