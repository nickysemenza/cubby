import { buildActorContext } from "@cubby/schemas/context";
import { userId } from "@cubby/schemas/identifiers";
import { groupBy } from "es-toolkit";

import {
  lockReclassifyTargetEmails,
  startReclassifyRun,
} from "~/domains/purchase-import/server/repo/gmail/reclassify-state";
import {
  hasDailyRetainedClassificationRoster,
  retainedClassificationKeyPrefix,
  selectRetainedClassificationTargets,
} from "~/domains/purchase-import/server/repo/gmail/retained-classification-admission";
import { readMailImportSettings } from "~/domains/purchase-import/server/repo/mail-import-settings";
import { householdLocalDate, quietHoursEnd } from "~/lib/household-date";
import type { Database } from "~/server/db";

type PageTransaction = <T>(work: (tx: Database) => Promise<T>) => Promise<T>;

/** A frozen daily roster uses the ordinary Reclassify Pass and Ask recovery. */
export async function admitRetainedMailClassification(
  db: Database,
  transaction: PageTransaction,
) {
  if (quietHoursEnd()) return;
  const day = householdLocalDate();
  if (await hasDailyRetainedClassificationRoster(db, day)) return;
  const targets = await selectRetainedClassificationTargets(db);
  if (!targets.length) return;
  await transaction(async (tx) => {
    if (
      quietHoursEnd() ||
      (await hasDailyRetainedClassificationRoster(tx, day))
    )
      return;
    const { enabledMailboxes } = await readMailImportSettings(tx, true);
    const enabled = new Set(enabledMailboxes);
    const eligible = targets.filter(({ mailboxId }) => enabled.has(mailboxId));
    const groups = groupBy(eligible, (item) =>
      JSON.stringify([item.ledgerPartyId, item.mailboxId]),
    );
    // Acquire all email-reconcile advisory locks in global sorted order before
    // any per-group Email row lock to preserve canonical lock ordering.
    await lockReclassifyTargetEmails(
      tx,
      eligible.map((item) => item.id),
    );
    for (const [mailbox, group] of Object.entries(groups)) {
      const [first] = group;
      if (!first) continue;
      await startReclassifyRun(
        tx,
        buildActorContext(userId.parse(first.actorUserId), "system"),
        "relevance",
        group,
        `${retainedClassificationKeyPrefix}${day}:${mailbox}`,
        undefined,
        true,
      );
    }
  });
}
