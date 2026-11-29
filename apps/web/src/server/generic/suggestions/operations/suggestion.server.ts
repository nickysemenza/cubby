import { suggestionContract } from "~/contracts/suggestion.contract";
import { applyFieldAuthorityAction } from "~/server/ai/fields/repo/field-actions";
import { readFieldGuess } from "~/server/ai/fields/repo/field-origin";
import {
  readResearchBasis,
  recordFieldResearch,
} from "~/server/ai/fields/research-record";
import { withAfterCommitScope } from "~/server/db/helpers/core";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  reviewSuggestion,
  reviewSuggestionBatch,
} from "~/server/generic/suggestions/repo/review";
import { buildCrudServices } from "~/server/http/request-context";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const suggestionHandlers = implementOperationDomain(suggestionContract, {
  review: (context, input) => reviewSuggestion(context.db, context, input),
  fieldGuess: async (context, input) => ({
    guess: await readFieldGuess(
      context.db,
      input.entity,
      await resolveOrThrow(context.db, input.entity, input.id),
      input.field,
    ),
  }),
  fieldAuthority: (context, input) =>
    applyFieldAuthorityAction(context.db, context.actorContext, input),
  researchBasis: (context, input) => readResearchBasis(context.db, input),
  research: (context, input) =>
    recordFieldResearch(context.db, context.actorContext, input, (tx, notes) =>
      executeEntity(
        {
          ...buildCrudServices(tx),
          db: tx,
          actorContext: context.actorContext,
        },
        entityCommandSchema.parse({
          action: "update",
          entity: input.entity,
          id: input.id,
          data: { notes },
        }),
      ).then(() => undefined),
    ),
  reviewBatch: (context, input) =>
    withAfterCommitScope(() =>
      reviewSuggestionBatch(context.db, context, input),
    ),
});
