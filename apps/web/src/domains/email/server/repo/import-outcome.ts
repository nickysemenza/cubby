import {
  emailImportOutcomeDetail,
  type EmailImportOutcomeDetail,
} from "@cubby/schemas/email-fields";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { inArray, sql, type SQL } from "drizzle-orm";

import type { RepositoryQueryInput } from "~/server/db/repository-access.boundary";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { email } from "~/server/db/schema";

/** Outcome and link state are projected directly onto `"Email"` by `reconcileEmail`. */
export const emailImportOutcomeSql = (): SQL<string | null> =>
  sql`"Email"."latestOutcome"`;

export async function loadEmailImportOutcomes(
  db: RepositoryQueryInput,
  rows: readonly {
    id: string;
    accepted?: boolean | null;
  }[],
): Promise<Map<string, EmailImportOutcomeDetail>> {
  if (rows.length === 0) return new Map();
  const snapshots = await repositoryQueries(db)
    .select({
      id: email.id,
      latestOutcomeDetail: email.latestOutcomeDetail,
      projectionComputedAt: email.projectionComputedAt,
    })
    .from(email)
    .where(
      inArray(
        email.id,
        rows.map((row) => parseEntityId("email", row.id)),
      ),
    );
  const outcomes = new Map<string, EmailImportOutcomeDetail>();
  for (const snap of snapshots) {
    if (!snap.projectionComputedAt) continue;
    const parsed = emailImportOutcomeDetail.safeParse(snap.latestOutcomeDetail);
    if (parsed.success) outcomes.set(snap.id, parsed.data);
  }
  return outcomes;
}
