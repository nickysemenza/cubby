import type { ActorContext } from "@cubby/schemas/context";

import type { Database } from "~/server/db/database";
import {
  loadTransactionRefKeeper,
  retireTransactionRefClaims,
  transactionRefKeeper,
} from "~/server/domains/financial-transaction/repo/financial-source-evidence";
import { transactionRefKeeperField } from "~/server/domains/financial-transaction/repo/work-facts";
import { createAppError } from "~/server/errors/app-error";
import { decide, householdWrite, reconcileNow } from "~/server/kernel/api";

/** A keeper answer removes only other claims in the reviewed group. */
export async function keepTransactionReference(
  db: Database,
  actor: ActorContext,
  memberPartyId: string | null,
  rawAnswer: unknown,
  recordId: string,
) {
  const answer = transactionRefKeeper.parse(rawAnswer);
  await householdWrite(db, async (tx) => {
    const current = await loadTransactionRefKeeper(tx, answer, memberPartyId);
    const key = current.rows[0]?.key;
    if (
      !key ||
      !current.rows.every((row) => row.accessible) ||
      current.rows.map((row) => row.id).join() !== answer.claimantIds.join() ||
      !answer.claimantIds.includes(answer.keeperId) ||
      !answer.claimantIds.includes(recordId)
    )
      throw createAppError(
        "MACHINERY_DECISION_NOT_OFFERED",
        "The reference claims changed. Refresh the question before choosing a keeper.",
      );
    await retireTransactionRefClaims(tx, answer);
    const scope = { kind: "bankEvent", key };
    await decide(tx, actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `bank:${key}`,
        field: transactionRefKeeperField,
        value: answer,
        scopes: [scope],
      },
    ]);
    await reconcileNow(tx, [scope]);
  });
}
