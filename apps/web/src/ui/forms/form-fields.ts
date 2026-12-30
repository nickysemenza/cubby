import { locationShortcode } from "@cubby/schemas/identifiers";
import { z } from "zod";

/** An id-valued location picker (`PickerField` `store="id"`) that must be filled;
 * the picker writes "" when cleared. */
export const requiredLocationCode = z
  .string()
  .min(1, "Please select a location")
  .pipe(locationShortcode);
