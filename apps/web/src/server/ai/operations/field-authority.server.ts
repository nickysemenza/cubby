import { fieldAuthorityContract } from "~/contracts/field-authority.contract";
import { applyDirectFieldAuthorityAction } from "~/server/ai/fields/repo/direct-field-actions";
import { readFieldGuess } from "~/server/ai/fields/repo/field-origin";
import {
  readResearchBasis,
  recordFieldResearch,
} from "~/server/ai/fields/research-record";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { preloadEntityRuntime } from "~/server/entity-kernel/plugins";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { buildCrudServices } from "~/server/http/request-context";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const fieldAuthorityHandlers = implementOperationDomain(
  fieldAuthorityContract,
  {
    guess: async (context, input) => ({
      guess: await readFieldGuess(
        context.db,
        input.entity,
        await resolveOrThrow(context.db, input.entity, input.id),
        input.field,
      ),
    }),
    apply: async (context, input) => {
      if (input.entity === "product") await preloadEntityRuntime("product");
      return applyDirectFieldAuthorityAction(
        context.db,
        context.actorContext,
        input,
        (tx, id, field, value) =>
          executeEntity(
            {
              ...buildCrudServices(tx),
              db: tx,
              actorContext: context.actorContext,
            },
            entityCommandSchema.parse({
              action: "update",
              entity: "product",
              id,
              data: { [field]: value },
            }),
          ).then(() => undefined),
      );
    },
    researchBasis: (context, input) => readResearchBasis(context.db, input),
    research: async (context, input) => {
      await preloadEntityRuntime(input.entity);
      return recordFieldResearch(
        context.db,
        context.actorContext,
        input,
        (tx, notes) =>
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
      );
    },
  },
);
