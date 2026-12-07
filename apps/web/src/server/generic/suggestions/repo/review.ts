import {
  suggestionReviewInput,
  suggestionReviewBatchInput,
} from "@cubby/schemas/suggestion";
import { getErrorMessage } from "@cubby/shared";
import { z } from "zod";

import type { Database } from "~/server/db";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";

import { reviewGap } from "./gap-review";

export type Review = z.infer<typeof suggestionReviewInput>;

/** Field reviews settle their kernel gap. */
export async function reviewSuggestion(
  db: Database,
  context: EntityKernelContext,
  raw: z.input<typeof suggestionReviewInput>,
) {
  const input = suggestionReviewInput.parse(raw);
  const gap = await reviewGap(db, context, input);
  if (gap) return gap;
  throw new Error("Suggestion not found");
}

export async function reviewSuggestionBatch(
  db: Database,
  context: EntityKernelContext,
  raw: z.input<typeof suggestionReviewBatchInput>,
) {
  const { items } = suggestionReviewBatchInput.parse(raw);
  const results = [];
  for (const item of items) {
    try {
      results.push({
        ...(await reviewSuggestion(db, context, item)),
        ok: true as const,
      });
    } catch (error) {
      results.push({
        suggestionId: item.suggestionId ?? null,
        ok: false as const,
        error: getErrorMessage(error),
      });
    }
  }
  return results;
}
