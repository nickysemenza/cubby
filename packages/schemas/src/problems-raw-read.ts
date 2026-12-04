/** Repository detector DTOs retain calculation evidence; operations own public serialization. */
import { z } from "zod";
import * as publicProblems from "./problems";
export * from "./problems";
export { rawIngredientWithPartialCoverageSchema as ingredientWithPartialCoverageSchema } from "./problems";
export { rawProductWithIslandedMappingsSchema as productWithIslandedMappingsSchema } from "./problems";

export const problemDetectors = publicProblems.rawProblemDetectors;
export type ProblemItem<K extends publicProblems.ProblemKey> = z.infer<
  (typeof problemDetectors)[K]["item"]
>;
