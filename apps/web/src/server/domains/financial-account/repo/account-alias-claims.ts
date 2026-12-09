import type { ActorContext } from "@cubby/schemas/context";
import { financialAccountSourceAliases } from "@cubby/schemas/financial-account";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import { isEqual } from "es-toolkit";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  financialAccount,
  sourceTransactionRecord,
} from "~/server/db/retained-tables";
import { decision } from "~/server/db/tables/field-provenance";
import { externalAlias } from "~/server/domains/financial-transaction/policy/statement-account";
import { reconcileBankTransaction } from "~/server/domains/financial-transaction/repo/reconcile-bank-transaction";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntries } from "~/server/generic/audit-log/repo/audit-log";

export const accountAliasPrefix = "work:account-alias:";
export const accountAliasKeeperField = "accountAliasKeeper";

const claimant = z.object({ id: z.uuid(), claims: z.array(z.json()).min(1) });
const keeper = z.object({
  source: z.string().min(1),
  value: z.string().min(1),
  claimants: z.array(claimant).min(2),
  keeperId: z.uuid(),
});

type Claimant = z.infer<typeof claimant> & {
  shortcode: string;
  party: string | null;
};

const groupKey = (source: string, value: string) =>
  accountAliasPrefix + externalAlias(source, value);

const aliases = sql`jsonb_array_elements(CASE
  WHEN jsonb_typeof(a."sourceAliases") = 'array' THEN a."sourceAliases"
  ELSE '[]'::jsonb END)`;

function roster(source: SQL, value: SQL) {
  return sql`SELECT a.id::text AS id, a.shortcode, a."ledgerPartyId" AS party,
    jsonb_agg(claim.entry ORDER BY claim.entry::text) AS claims
    FROM "FinancialAccount" a CROSS JOIN LATERAL ${aliases} AS claim(entry)
    WHERE ${notDeleted("a")} AND claim.entry->>'source' = ${source}
      AND claim.entry->>'externalAccountId' = ${value}
    GROUP BY a.id, a.shortcode, a."ledgerPartyId"`;
}

export async function keepAccountAlias(
  db: Database,
  actor: ActorContext,
  memberPartyId: string,
  rawAnswer: unknown,
  recordId: string,
) {
  if (actor.runId || actor.agentId?.startsWith("pi:") || !memberPartyId)
    throw createAppError(
      "HOUSEHOLD_MEMBER_REQUIRED",
      "A household member must answer this claimant group.",
    );
  const answer = keeper.parse(rawAnswer);
  await withMoneyLock(db, async (tx) => {
    const q = getDb(tx);
    const scopeKey = groupKey(answer.source, answer.value);
    const current = (
      await q.execute<Claimant>(
        sql`SELECT * FROM (${roster(sql`${answer.source}`, sql`${answer.value}`)}) claim ORDER BY id`,
      )
    ).rows;
    if (
      current.length < 2 ||
      current.some(({ party }) => party !== memberPartyId) ||
      !isEqual(
        current.map(({ id, claims }) => ({ id, claims })),
        answer.claimants,
      ) ||
      !current.some(({ id }) => id === recordId) ||
      !current.some(({ id }) => id === answer.keeperId)
    )
      throw createAppError(
        "MACHINERY_DECISION_NOT_OFFERED",
        "The account claims changed. Refresh the question before choosing a keeper.",
      );
    for (const claim of current) {
      if (claim.id === answer.keeperId) continue;
      const [before] = await q
        .select()
        .from(financialAccount)
        .where(
          eq(financialAccount.id, parseEntityId("financialAccount", claim.id)),
        );
      if (!before)
        throw new Error("An account claimant disappeared under the write gate");
      const sourceAliases = financialAccountSourceAliases.parse(
        before.sourceAliases.filter(
          (alias) =>
            alias.source !== answer.source ||
            alias.externalAccountId !== answer.value,
        ),
      );
      await q
        .update(financialAccount)
        .set({ sourceAliases, updatedAt: new Date() })
        .where(
          eq(financialAccount.id, parseEntityId("financialAccount", claim.id)),
        );
      await logAuditEntries(tx, actor, [
        {
          entityKind: "financialAccount",
          entityId: claim.id,
          action: "update",
          changes: {
            sourceAliases: { from: before.sourceAliases, to: sourceAliases },
          },
        },
      ]);
    }
    await repositoryQueries(tx)
      .insert(decision)
      .values({
        channel: "assignment",
        kind: "set",
        subject: `bank:${scopeKey}`,
        slot: accountAliasKeeperField,
        field: accountAliasKeeperField,
        value: answer,
        other: null,
        actorKind: "member",
        actorId: actor.userId,
      });
    const waitingRecords = await q
      .select({
        id: sourceTransactionRecord.id,
        currentObservationId: sourceTransactionRecord.currentObservationId,
      })
      .from(sourceTransactionRecord)
      .where(
        and(
          eq(sourceTransactionRecord.source, answer.source),
          eq(sourceTransactionRecord.providerAccountId, answer.value),
          eq(sourceTransactionRecord.id, sourceTransactionRecord.eventId),
          isNull(sourceTransactionRecord.acceptedTransactionId),
          isNull(sourceTransactionRecord.retiredAt),
          isNull(sourceTransactionRecord.withdrawnAt),
          notDeleted(sourceTransactionRecord),
        ),
      );
    for (const waiting of waitingRecords) {
      await reconcileBankTransaction(
        tx,
        waiting.currentObservationId ?? waiting.id,
        { actor },
      );
    }
  });
}
