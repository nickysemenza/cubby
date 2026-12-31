import { duplicatesContract } from "~/contracts/duplicates.contract";
import { loadDuplicateTypeRegistry } from "~/server/entity-kernel/plugins";
import { createAppError } from "~/server/errors/app-error";
import {
  keepSeparateDuplicates,
  mergeDuplicates,
} from "~/server/generic/duplicates/answer";
import { readLikelyDuplicatesList } from "~/server/generic/duplicates/read";
import { isDirectMember } from "~/server/lib/member-actor";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const duplicatesHandlers = implementOperationDomain(duplicatesContract, {
  list: async (context, input) => {
    const registry = await loadDuplicateTypeRegistry();
    return readLikelyDuplicatesList(context.db, registry, input);
  },
  keepSeparate: async (context, input) => {
    const party = isDirectMember(context.actorContext)
      ? await context.currentParty()
      : null;
    if (!party) {
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "A household member must keep duplicate records separate.",
      );
    }
    const registry = await loadDuplicateTypeRegistry();
    return keepSeparateDuplicates(
      context.db,
      registry,
      context.actorContext,
      party.id,
      input,
    );
  },
  merge: async (context, input) => {
    const party = isDirectMember(context.actorContext)
      ? await context.currentParty()
      : null;
    if (!party) {
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "A household member must merge duplicate records.",
      );
    }
    const registry = await loadDuplicateTypeRegistry();
    return mergeDuplicates(
      context.db,
      registry,
      context.actorContext,
      party.id,
      input,
    );
  },
});
