import {
  openAiChatModelSchema,
  openAiEffortSchema,
} from "@cubby/schemas/values/ai/models";
import { z } from "zod";

/**
 * A model peer's override of the purchase agent's pinned Responses model:
 * live coordinator eval candidates swap in through `swapResponsesModel`.
 * The peers rewrite OpenAI Responses bodies only, so a model reached over another
 * protocol is refused rather than sent upstream on the wrong one.
 */
export const modelSwapSchema = z.object({
  model: z.enum(openAiChatModelSchema.options, {
    error: (issue) =>
      `The model peer speaks only OpenAI Responses; ${String(issue.input)} is not a declared OpenAI chat model`,
  }),
  effort: openAiEffortSchema,
});
export type ModelSwap = z.infer<typeof modelSwapSchema>;

const requestBody = z.looseObject({
  reasoning: z.looseObject({}).optional(),
});

export const evalUsageReport = z.object({
  requests: z.number(),
  failedRequests: z.number(),
  /** Responses-style: includes `cachedInputTokens`. */
  inputTokens: z.number(),
  cachedInputTokens: z.number(),
  outputTokens: z.number(),
  reasoningTokens: z.number(),
  modelMs: z.number(),
  transport: z.enum(["chatgpt", "gateway"]).optional(),
  failures: z
    .array(
      z.object({
        stage: z.enum(["http", "transport", "stream"]),
        status: z.number().int().optional(),
        message: z.string().max(2000),
      }),
    )
    .max(8)
    .optional(),
  calls: z.array(
    z.object({
      inputTokens: z.number(),
      cachedInputTokens: z.number(),
      outputTokens: z.number(),
    }),
  ),
});
export type EvalUsage = z.infer<typeof evalUsageReport>;

export const emptyEvalUsage = (): EvalUsage => ({
  requests: 0,
  failedRequests: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  modelMs: 0,
  calls: [],
});

/** The Responses request body with the swapped model and reasoning effort; every other setting is kept. */
export function swapResponsesModel(body: unknown, swap: ModelSwap) {
  const parsed = requestBody.parse(body);
  return {
    ...parsed,
    model: swap.model,
    reasoning: { ...parsed.reasoning, effort: swap.effort },
  };
}
