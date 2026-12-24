import {
  emailImportOutcomeDetail,
  type EmailImportOutcomeDetail,
} from "@cubby/schemas/email-fields";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { sql, type SQL } from "drizzle-orm";

import { uuidArrayParam } from "~/server/db/helpers/query";
import type { RepositoryQueryInput } from "~/server/db/repository-access.boundary";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { email } from "~/server/db/schema";

/** Outcome and link state are projected directly onto `"Email"` by `reconcileEmail`. */
export const emailImportOutcomeSql = (): SQL<string | null> =>
  sql`"Email"."latestOutcome"`;

/** Parse a projected `"Email"` outcome snapshot already fetched by a caller. */
export function parseEmailImportOutcomeDetail(snap: {
  latestOutcomeDetail: unknown;
  projectionComputedAt: Date | string | null;
}): EmailImportOutcomeDetail | null {
  if (!snap.projectionComputedAt) return null;
  const parsed = emailImportOutcomeDetail.safeParse(snap.latestOutcomeDetail);
  return parsed.success ? parsed.data : null;
}

export async function loadEmailImportOutcomes(
  db: RepositoryQueryInput,
  rows: readonly {
    id: string;
    accepted?: boolean | null;
  }[],
): Promise<Map<string, EmailImportOutcomeDetail>> {
  if (rows.length === 0) return new Map();
  const ids = [...new Set(rows.map((row) => parseEntityId("email", row.id)))];
  const snapshots = await repositoryQueries(db)
    .select({
      id: email.id,
      latestOutcomeDetail: email.latestOutcomeDetail,
      projectionComputedAt: email.projectionComputedAt,
    })
    .from(email)
    .where(sql`${email.id} = ANY(${uuidArrayParam(ids)})`);
  const outcomes = new Map<string, EmailImportOutcomeDetail>();
  for (const snap of snapshots) {
    const parsed = parseEmailImportOutcomeDetail(snap);
    if (parsed) outcomes.set(snap.id, parsed);
  }
  return outcomes;
}
