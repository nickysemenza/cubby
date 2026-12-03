import { nutritionBasis } from "@cubby/schemas/nutrition";
import { z } from "zod";

export const recipeExportSearchSchema = z.object({
  format: z.enum(["prep", "matrix"]).optional().catch(undefined),
  scale: z.number().positive().optional().catch(undefined),
  nutritionBasis: nutritionBasis.optional(),
});
