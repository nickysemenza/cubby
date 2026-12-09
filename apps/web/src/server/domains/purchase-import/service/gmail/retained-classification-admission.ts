import { buildActorContext } from "@cubby/schemas/context";
import { userId } from "@cubby/schemas/identifiers";
import { groupBy } from "es-toolkit";

import { householdLocalDate, quietHoursEnd } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { startReclassifyRun } from "~/server/domains/purchase-import/repo/gmail/reclassify-state";
import {
  hasDailyRetainedClassificationRoster,
  retainedClassificationKeyPrefix,
  selectRetainedClassificationTargets,
} from "~/server/domains/purchase-import/repo/gmail/retained-classification-admission";

import { uncertainMailFeature } from "./uncertain-mail-decision";

type PageTransaction = <T>(work: (tx: Database) => Promise<T>) => Promise<T>;

/** A frozen daily roster uses the ordinary Reclassify Pass and Ask recovery. */
export async function admitRetainedMailClassification(
  db: Database,
  transaction: PageTransaction,
) {
  if (quietHoursEnd()) return;
  const day = householdLocalDate();
  if (await hasDailyRetainedClassificationRoster(db, day)) return;
  const targets = await selectRetainedClassificationTargets(
    db,
    uncertainMailFeature.promptVersion,
  );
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
        group.map((target) => ({
          ...target,
          ...(target.cached && { answerOnly: true as const }),
        })),
        `${retainedClassificationKeyPrefix}${day}:${mailbox}`,
        undefined,
        true,
      );
    }
  });
}
