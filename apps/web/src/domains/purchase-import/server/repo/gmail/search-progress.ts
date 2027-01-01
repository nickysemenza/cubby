import {
  summarizeMailSearchProgress,
  type MailboxCoverage,
  type MailSearchProgress,
} from "@cubby/schemas/mailbox-research";
import type { SyncActivityDay } from "@cubby/schemas/sync-activity";

import { loadGmailCursor } from "~/domains/purchase-import/server/repo/gmail/persistence";
import {
  listGmailSyncTargets,
  listMemberMailboxes,
} from "~/domains/purchase-import/server/repo/gmail/targets";
import { householdLocalDate } from "~/lib/household-date";
import { denseSyncDays } from "~/lib/sync-activity";
import type { Database } from "~/server/db";

/** Targeted searches finished per household day over the last SYNC_ACTIVITY_DAYS. */
export function mailSearchDaysFromCoverage(
  coverage: MailboxCoverage | null | undefined,
  today?: string,
): SyncActivityDay[] {
  const byDay = new Map<string, number>();
  for (const entry of coverage?.scoped ?? []) {
    if (!entry.completed || !entry.completedAt) continue;
    const day = householdLocalDate(new Date(entry.completedAt));
    byDay.set(day, (byDay.get(day) ?? 0) + 1);
  }
  return denseSyncDays(byDay, today);
}

/** Each mailbox with its targeted-search progress, counted over today's targets. */
export async function withMailSearchProgress<T extends { mailboxId: string }>(
  db: Database,
  ledgerPartyId: string,
  mailboxes: readonly T[],
): Promise<
  (T & {
    searches: MailSearchProgress;
    searchDays: SyncActivityDay[];
    lastSearchAt: string | null;
    lastCheckedAt: string | null;
  })[]
> {
  const members = (await listMemberMailboxes(db, true)).filter(
    (member) => member.ledgerPartyId === ledgerPartyId,
  );
  const targets = await listGmailSyncTargets(db, undefined, undefined, {
    members,
  });
  return Promise.all(
    mailboxes.map(async (mailbox) => {
      const { coverage, lastPolledAt } = await loadGmailCursor(db, {
        ledgerPartyId,
        mailboxId: mailbox.mailboxId,
      });
      const target = targets.find((row) => row.mailboxId === mailbox.mailboxId);
      const finished = (coverage?.scoped ?? []).flatMap(
        ({ completed, completedAt }) =>
          completed && completedAt ? [completedAt] : [],
      );
      return {
        ...mailbox,
        searchDays: mailSearchDaysFromCoverage(coverage),
        lastSearchAt: finished.sort().at(-1) ?? null,
        lastCheckedAt: lastPolledAt?.toISOString() ?? null,
        searches: summarizeMailSearchProgress(
          coverage,
          target?.scopedQueries ?? [],
          target?.recentChargeKeys,
          target?.searchPriorities,
        ),
      };
    }),
  );
}
