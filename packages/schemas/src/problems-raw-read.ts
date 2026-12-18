/** Repository detector DTOs retain calculation evidence; operations own public serialization. */
import { z } from "zod";
import { type ProblemKey, rawProblemDetectors } from "./problems";
export {
  dryRunPruneAliasesOut,
  dryRunReparseOut,
  type IngredientWithUnusedAliases,
  ingredientWithUnusedAliasesSchema,
  type MaintenanceCounts,
  type ProblemKey,
  type StaleIngredientParse,
  staleIngredientParseSchema,
} from "./problems";
export { rawIngredientWithPartialCoverageSchema as ingredientWithPartialCoverageSchema } from "./problems";
export { rawProductWithIslandedMappingsSchema as productWithIslandedMappingsSchema } from "./problems";

export const problemDetectors = rawProblemDetectors;
export type ProblemItem<K extends ProblemKey> = z.infer<
  (typeof problemDetectors)[K]["item"]
>;
