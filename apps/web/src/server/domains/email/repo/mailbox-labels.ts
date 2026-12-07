import { and, eq, inArray } from "drizzle-orm";

import { account, user } from "~/server/db/auth.schema";
import {
  repositoryQueries as getDb,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";

/**
 * The address a member reads for each Gmail mailbox, keyed by the stored
 * `mailboxId` (the Google account's numeric subject). Titles and hints show
 * this instead of the 21-digit provider id; an unknown mailbox is absent.
 */
export async function readMailboxLabels(
  db: RepositoryQueryInput,
  mailboxIds: readonly string[],
): Promise<Map<string, string>> {
  const ids = [...new Set(mailboxIds)];
  if (!ids.length) return new Map();
  const rows = await getDb(db)
    .select({ mailboxId: account.accountId, address: user.email })
    .from(account)
    .innerJoin(user, eq(user.id, account.userId))
    .where(
      and(eq(account.providerId, "google"), inArray(account.accountId, ids)),
    );
  return new Map(rows.map((row) => [row.mailboxId, row.address]));
}

/** A mailbox as a person names it: its address, else the provider id. */
export const mailboxDisplay = (
  labels: ReadonlyMap<string, string>,
  mailboxId: string,
) => labels.get(mailboxId) ?? mailboxId;
