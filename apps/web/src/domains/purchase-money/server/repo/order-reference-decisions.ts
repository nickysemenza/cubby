import { and, eq, inArray } from "drizzle-orm";

import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import {
  decision,
  decisionCurrentState,
} from "~/server/db/tables/field-provenance";

export async function assertCurrentOrderReferences(
  db: RepositoryQueryInput,
  ids: string[],
) {
  const current = await repositoryQueries(db)
    .select({ id: decision.id })
    .from(decision)
    .innerJoin(
      decisionCurrentState,
      and(
        eq(decisionCurrentState.subject, decision.subject),
        eq(decisionCurrentState.channel, decision.channel),
        eq(decisionCurrentState.slot, decision.slot),
        eq(decisionCurrentState.decisionId, decision.id),
      ),
    )
    .where(inArray(decision.id, ids));
  if (current.length !== ids.length)
    throw new Error(
      "A different order line or share decision is current. Review the order again.",
    );
}
