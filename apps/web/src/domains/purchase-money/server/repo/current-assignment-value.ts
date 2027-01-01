import type { DecisionKind } from "@cubby/schemas/field-provenance";
import { and, eq } from "drizzle-orm";

import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { decisionCurrentState } from "~/server/db/tables/field-provenance";

/** A missing slot is undefined. A present slot can carry a null value. */
export async function readCurrentAssignmentValue(
  db: Database,
  subject: string,
  slot: string,
  kind?: DecisionKind,
) {
  const [row] = await repositoryQueries(db)
    .select({ value: decisionCurrentState.value })
    .from(decisionCurrentState)
    .where(
      and(
        eq(decisionCurrentState.channel, "assignment"),
        eq(decisionCurrentState.subject, subject),
        eq(decisionCurrentState.slot, slot),
        kind === undefined ? undefined : eq(decisionCurrentState.kind, kind),
      ),
    );
  return row?.value;
}
