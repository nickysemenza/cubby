import {
  suggestionReviewInput,
  suggestionReviewBatchInput,
  suggestionSubjects,
} from "@cubby/schemas/suggestion";
import { getErrorMessage } from "@cubby/shared";
import { and, eq, notInArray } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { suggestionTable } from "~/server/db/schema";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { recordFeedbackWithInsertion } from "~/server/generic/suggestions/repo/suggestion";
import { isReviewFamily } from "~/server/generic/suggestions/repo/suggestion-record-discovery";
import { transitionSuggestionState } from "~/server/generic/suggestions/repo/suggestion-state";

import { reviewGap } from "./gap-review";

export type Review = z.infer<typeof suggestionReviewInput>;

/**
 * Field reviews settle their kernel gap. A retained Suggestion row of another
 * family takes history Feedback only: no family publishes or applies rows.
 */
export async function reviewSuggestion(
  db: Database,
  context: EntityKernelContext,
  raw: z.input<typeof suggestionReviewInput>,
) {
  const input = suggestionReviewInput.parse(raw);
  const gap = await reviewGap(db, context, input);
  if (gap) return gap;
  const [prediction] = input.suggestionId
    ? await getDb(db)
        .select({
          id: suggestionTable.id,
          family: suggestionTable.family,
          subject: suggestionTable.subject,
        })
        .from(suggestionTable)
        .where(
          and(
            eq(suggestionTable.id, input.suggestionId),
            notInArray(suggestionTable.family, ["field", "recommendation"]),
          ),
        )
        .limit(1)
    : [];
  if (!prediction) throw new Error("Suggestion not found");
  const name = prediction.family;
  if (!isReviewFamily(name))
    throw new Error(`${name} Suggestions are not reviewed as Suggestions`);
  suggestionSubjects[name].parse(prediction.subject);
  if (input.intent !== "history")
    throw new Error(
      `Retained ${name} Suggestions take history Feedback only; nothing applies them`,
    );
  if (input.suppression)
    throw new Error(
      "This Suggestion does not declare a presentation suppression scope",
    );
  const { event } = await recordFeedbackWithInsertion(db, {
    ...input,
    suggestionId: prediction.id,
    authority: "member",
    actorUserId: context.actorContext.userId,
    metadata: {
      kind: "assessment_review",
      application: input.application ?? null,
      expectedFingerprint: input.expectedFingerprint ?? null,
    },
  });
  const status = await withTransactionDatabase(db, async (transactionDb) => {
    const [state] = await getDb(transactionDb)
      .select({
        id: suggestionTable.id,
        active: suggestionTable.active,
        status: suggestionTable.status,
      })
      .from(suggestionTable)
      .where(eq(suggestionTable.id, prediction.id))
      .for("update")
      .limit(1);
    if (
      !state?.active ||
      ["applied", "superseded"].includes(state.status) ||
      input.verdict === "uncertain"
    )
      return state?.status ?? "historical";
    const nextStatus = input.verdict === "wrong" ? "rejected" : "resolved";
    await transitionSuggestionState(transactionDb, state.id, {
      status: nextStatus,
      ...(input.correction.present && { correctValue: input.correction.value }),
    });
    return nextStatus;
  });
  return {
    suggestionId: prediction.id,
    feedbackId: event.id,
    status,
    applied: false,
  };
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
