/** Repository detector DTOs retain calculation evidence; operations own public serialization. */
import { z } from "zod";
import * as publicProblems from "./problems";
export {
  type AllProblems,
  baseKind,
  deleteUnusedIngredientsInput,
  deleteUnusedIngredientsOut,
  dryRunPruneAliasesOut,
  dryRunReparseOut,
  duplicateProductIdentitySchema,
  duplicateUniqueProductSchema,
  type IngredientWithUnusedAliases,
  ingredientWithUnusedAliasesSchema,
  type MaintenanceCounts,
  maintenanceCountsSchema,
  PROBLEM_CLASS,
  PROBLEM_DECISION,
  type ProblemClass,
  type ProblemKey,
  type ProblemLane,
  problemLiveReadProjections,
  type ProblemsCount,
  problemsCountSchema,
  problemsPruneAliasesEventSchema,
  problemsReparseEventSchema,
  type ProductConversionCoverageFreshness,
  rawIngredientWithPartialCoverageSchema,
  rawProblemDetectors,
  rawProductWithIslandedMappingsSchema,
  referentialLivenessViolationsMcpOut,
  type StaleIngredientParse,
  staleIngredientParseSchema,
} from "./problems";
export { rawIngredientWithPartialCoverageSchema as ingredientWithPartialCoverageSchema } from "./problems";
export { rawProductWithIslandedMappingsSchema as productWithIslandedMappingsSchema } from "./problems";

export const problemDetectors = publicProblems.rawProblemDetectors;
export type ProblemItem<K extends publicProblems.ProblemKey> = z.infer<
  (typeof problemDetectors)[K]["item"]
>;
