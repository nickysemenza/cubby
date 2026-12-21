import { buildActorContext } from "@cubby/schemas/context";
import { userId } from "@cubby/schemas/identifiers";
import { groupBy } from "es-toolkit";

import { startReclassifyRun } from "~/domains/purchase-import/server/repo/gmail/reclassify-state";
import {
  hasDailyRetainedClassificationRoster,
  retainedClassificationKeyPrefix,
  selectRetainedClassificationTargets,
} from "~/domains/purchase-import/server/repo/gmail/retained-classification-admission";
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
  const groups = groupBy(targets, (item) =>
    JSON.stringify([item.ledgerPartyId, item.mailboxId]),
  );
  await transaction(async (tx) => {
    if (
      quietHoursEnd() ||
      (await hasDailyRetainedClassificationRoster(tx, day))
    )
      return;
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
