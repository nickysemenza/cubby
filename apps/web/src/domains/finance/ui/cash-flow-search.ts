import {
  cashFlowCommitmentMovesSchema,
  cashFlowHorizonSchema,
  cashFlowIrregularModeSchema,
  cashFlowProjectionInput,
} from "@cubby/schemas/cash-flow";
import { z } from "zod";

/** `/finance/cash-flow` URL state. Scenarios live here only (decision 17). */
export const cashFlowSearchSchema = z.object({
  horizon: z.coerce
    .number()
    .pipe(cashFlowHorizonSchema)
    .optional()
    .catch(undefined),
  notStarted: z.boolean().optional().catch(undefined),
  irregular: cashFlowIrregularModeSchema.optional().catch(undefined),
  category: cashFlowProjectionInput.shape.categoryIds.catch(undefined),
  commitmentMoves: cashFlowCommitmentMovesSchema.optional().catch(undefined),
  scenarios: cashFlowProjectionInput.shape.scenarios
    .removeDefault()
    .optional()
    .catch(undefined),
});
export type CashFlowSearch = z.infer<typeof cashFlowSearchSchema>;

export const cashFlowSearchDefaults = {
  horizon: undefined,
  notStarted: undefined,
  irregular: undefined,
  category: undefined,
  scenarios: undefined,
  commitmentMoves: undefined,
} as const;

export const cashFlowInputFromSearch = (search: CashFlowSearch) => ({
  horizonMonths: search.horizon ?? 12,
  includeNotStarted: search.notStarted ?? false,
  irregular: search.irregular ?? ("grouped" as const),
  ...(search.category?.length ? { categoryIds: search.category } : {}),
  scenarios: search.scenarios ?? [],
  commitmentMoves: search.commitmentMoves,
});
