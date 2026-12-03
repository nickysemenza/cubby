import type { ActorContext } from "@cubby/schemas/context";

import type { Database } from "~/server/db/database";
import {
  financialSourceRefsFor,
  loadTransactionRefKeeper,
  retireTransactionRefClaims,
  transactionRefKeeper,
} from "~/server/domains/financial-transaction/repo/financial-source-evidence";
import { transactionRefKeeperField } from "~/server/domains/financial-transaction/repo/work-facts";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntries } from "~/server/generic/audit-log/repo/audit-log";
import {
  decide,
  householdWrite,
  raiseKeys,
  reconcileNow,
  rowKey,
} from "~/server/kernel/api";

/** A keeper answer removes only other claims in the reviewed group. */
export async function keepTransactionReference(
  db: Database,
  actor: ActorContext,
  memberPartyId: string | null,
  rawAnswer: unknown,
  recordId: string,
) {
  if (actor.runId || actor.agentId?.startsWith("pi:") || !memberPartyId)
    throw createAppError(
      "HOUSEHOLD_MEMBER_REQUIRED",
      "A household member must answer this claimant group.",
    );
  const answer = transactionRefKeeper.parse(rawAnswer);
  await householdWrite(db, async (tx) => {
    const current = await loadTransactionRefKeeper(tx, answer, memberPartyId);
    const key = current[0]?.key;
    if (
      !key ||
      !current.every((row) => row.accessible) ||
      current.map((row) => row.id).join() !== answer.claimantIds.join() ||
      !answer.claimantIds.includes(answer.keeperId) ||
      !answer.claimantIds.includes(recordId)
    )
      throw createAppError(
        "MACHINERY_DECISION_NOT_OFFERED",
        "The reference claims changed. Refresh the question before choosing a keeper.",
      );
    const before = await financialSourceRefsFor(tx, answer.claimantIds);
    const retired = await retireTransactionRefClaims(tx, answer);
    const changed = [
      ...new Set(retired.map(({ transactionId }) => transactionId)),
    ];
    const after = await financialSourceRefsFor(tx, changed);
    await logAuditEntries(
      tx,
      actor,
      changed.map((transactionId) => ({
        entityKind: "financialTransaction",
        entityId: transactionId,
        action: "update",
        changes: {
          sourceRefs: {
            from: before.get(transactionId) ?? [],
            to: after.get(transactionId) ?? [],
          },
        },
      })),
    );
    await raiseKeys(
      tx,
      retired.map(({ id }) => rowKey("FinancialEvidenceAlias", id)),
      "financial source references changed",
    );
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
    await reconcileNow(tx, [scope], { revive: actor });
  });
}
