import {
  auditChannelSchema,
  buildActorContext,
  type ActorContext,
} from "@cubby/schemas/context";
import { userId } from "@cubby/schemas/identifiers";
import {
  statementHistorySelector,
  statementHistoryOut,
} from "@cubby/schemas/statement-decision";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { sourceOccurrenceHasUnresolvedHistory } from "~/server/db/computed/source-occurrence-history-sql";
import { notDeleted } from "~/server/db/helpers/predicates";
import { kernelPass } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  financialAccount,
  financialTransaction,
  sourceTransactionRecord,
  sourceOccurrence,
  vendor,
} from "~/server/db/schema";
import { matchStatementAccount } from "~/server/domains/financial-transaction/policy/statement-account";
import { descriptorAcceptedTransactions } from "~/server/domains/financial-transaction/repo/money-read-indexes";
import { statementAcceptance } from "~/server/domains/transaction-import/repo/statement-decisions";
import { createAppError } from "~/server/errors/app-error";
import {
  decide,
  definePass,
  householdWrite,
  startPass,
  type DecisionInput,
} from "~/server/kernel/api";
import { withScopeWorkClass } from "~/server/kernel/context";

const PAGE_SIZE = 32;
export const CLASSIFY_HISTORY = "statement.classify-history";
const scan = z.object({
  history: statementHistorySelector,
  after: z.uuid().nullable(),
  totals: statementHistoryOut.omit({ continuation: true }),
  through: z.string(),
  member: userId,
  client: z.string().nullable(),
  channel: auditChannelSchema,
});
type Selector = z.infer<typeof statementHistorySelector>;
type Scan = z.infer<typeof scan>;
export const historyHead = z.object({
  occurrenceId: z.uuid(),
  observationId: z.uuid(),
  accountId: z.uuid(),
});

/** Keyset pages examine only heads retained when the member requested the scan. */
async function acceptPage(tx: Database, actor: ActorContext, request: Scan) {
  const q = repositoryQueries(tx);
  const { history, after, through } = request;
  const rows = await q.execute<{
    id: string;
    head: string | null;
    source: string;
    descriptor: string;
    provider: string | null;
    date: string;
    account: string | null;
    assigned: boolean;
    booked: boolean;
    reason: string | null;
  }>(sql`
    SELECT o.id, r.id AS head, r.source, r."accountDescriptor" AS descriptor,r."providerAccountId" AS provider,r."statementDate" AS date,
      CASE WHEN account.id IS NULL THEN o."accountId"::text ELSE account.value #>> '{}' END AS account,
      account.id IS NOT NULL AS assigned,
      (o."acceptedTransactionId" IS NOT NULL OR EXISTS(SELECT 1 FROM "RecordKey" rk WHERE rk."scopeKind"='bankEvent' AND rk."scopeKey"=o.id::text AND rk.entity=${"financialTransaction"})) AS booked,
      CASE WHEN o."withdrawnAt" IS NOT NULL THEN 'withdrawn'
        WHEN o."supersededByOccurrenceId" IS NOT NULL OR o."replacementObservationId" IS NOT NULL THEN ${"superseded"}
        WHEN o.disposition <> ${"open"} THEN o.disposition
        WHEN o."reviewState" <> ${"ready"} THEN o."reviewState"
        WHEN r.id IS NULL THEN 'no_current_observation'
        WHEN accepted.kind=${"set"} AND (accepted.value='true'::jsonb OR accepted.value->>'observationId'=r.id::text) THEN 'already_accepted'
        WHEN (SELECT d.kind FROM "Decision" d WHERE d.subject='bank:' || o.id AND d.channel=${"rejection"} ORDER BY d.at DESC,d.id DESC LIMIT 1)=${"reject"} THEN ${"rejected"}
        WHEN ${sourceOccurrenceHasUnresolvedHistory(sql`o.id`, sql`o."acceptedTransactionId"`)} THEN ${"ownership_conflict"}
        WHEN NOT EXISTS (SELECT 1 FROM "EvidenceBinding" b WHERE b."scopeKind"='bankEvent' AND b."scopeKey"=o.id::text AND b.basis=${"baseline"}
          AND b."eventKey"='baseline:empty:bankEvent:' || o.id) THEN 'not_deferred_history'
        END AS reason
    FROM "SourceOccurrence" o LEFT JOIN "SourceTransactionRecord" r ON r.id=o."currentObservationId" AND r."occurrenceId"=o.id AND ${notDeleted("r")}
    LEFT JOIN LATERAL (SELECT d.kind, d.value FROM "Decision" d WHERE d.subject='bank:' || o.id
      AND d.channel=${"assignment"} AND d.slot=${"accept"} ORDER BY d.at DESC,d.id DESC LIMIT 1) accepted ON true
    LEFT JOIN LATERAL (SELECT d.id,d.value FROM "Decision" d WHERE d.subject IN ('bank:' || o.id,'sourceOccurrence:' || o.id)
       AND d.channel=${"assignment"} AND d.slot='accountId' ORDER BY d.at DESC,d.id DESC LIMIT 1) account ON true
    WHERE ${notDeleted("o")} AND o."createdAt" <= ${through}::timestamp AND (r.id IS NULL OR r."createdAt" <= ${through}::timestamp)
      ${after ? sql`AND o.id > ${after}::uuid` : sql``}
      ${history.from ? sql`AND r."statementDate" >= ${history.from}::date` : sql``}
      ${history.to ? sql`AND r."statementDate" <= ${history.to}::date` : sql``}
    ORDER BY o.id LIMIT ${PAGE_SIZE + 1}`);
  const page = rows.rows.slice(0, PAGE_SIZE);
  const accounts = await q
    .select({
      id: financialAccount.id,
      shortcode: financialAccount.shortcode,
      identity: financialAccount.identity,
      sourceAliases: financialAccount.sourceAliases,
      cardNumbers: financialAccount.cardNumbers,
      institution: vendor.name,
      aliases: vendor.aliases,
    })
    .from(financialAccount)
    .leftJoin(
      vendor,
      sql`${vendor.id}=${financialAccount.providerVendorId} AND ${notDeleted(vendor)}`,
    )
    .where(notDeleted(financialAccount));
  const roster = accounts.map((a) => ({
    ...a,
    institutions: a.institution ? [a.institution, ...(a.aliases ?? [])] : [],
  }));
  const skipped = { ...request.totals.skipped };
  const decisions: DecisionInput[] = [];
  const heads: z.infer<typeof historyHead>[] = [];
  let alreadyBooked = request.totals.alreadyBooked;
  for (const row of page) {
    let account = roster.find(
      (a) => a.id === row.account || a.shortcode === row.account,
    );
    if (!account && !row.assigned && row.head) {
      const evidence = {
        source: row.source,
        descriptor: row.descriptor,
        providerAccountId: row.provider,
        date: row.date,
      };
      let match = matchStatementAccount(evidence, roster);
      if (match.kind === "none" && match.learnable && row.provider) {
        const learned = await q
          .select({ id: financialTransaction.accountId })
          .from(financialTransaction)
          .where(
            descriptorAcceptedTransactions(
              row.source,
              row.descriptor,
              row.provider,
            ),
          );
        match = matchStatementAccount(
          evidence,
          roster,
          learned.map((a) => a.id),
        );
      }
      if (match.kind === "matched") account = match.account;
    }
    if ("accountId" in history && account?.shortcode !== history.accountId)
      continue;
    if (row.booked) {
      alreadyBooked++;
      continue;
    }
    const reason = row.reason ?? (!account ? "unresolved_account" : null);
    if (reason || !account || !row.head) {
      const key = reason ?? "no_current_observation";
      skipped[key] = (skipped[key] ?? 0) + 1;
      continue;
    }
    const head = {
      occurrenceId: row.id,
      observationId: row.head,
      accountId: account.id,
    };
    decisions.push(
      statementAcceptance(row.id, {
        observationId: row.head,
        accountId: account.id,
      }),
    );
    heads.push(head);
  }
  await withScopeWorkClass(true, () => decide(tx, actor, decisions));
  for (const head of heads)
    await startPass(tx, CLASSIFY_HISTORY, {
      key: head.observationId,
      cursor: head,
    });
  return {
    accepted: request.totals.accepted + heads.length,
    alreadyBooked,
    skipped,
    after: rows.rows.length > PAGE_SIZE ? page.at(-1)!.id : null,
  };
}

export const historyScanPass = definePass({
  name: "statement.accept-history",
  window: "routine",
  gate: "queued",
  async run(_db, cursor, claim) {
    const request = scan.parse(cursor);
    if (!request.after) return { done: true, cursor };
    return claim.fenced(async (tx) => {
      const { after, ...totals } = await acceptPage(
        tx,
        buildActorContext(request.member, request.channel, {
          oauthClientId: request.client,
        }),
        request,
      );
      const next = { ...request, after, totals };
      await claim.checkpoint?.(tx, next);
      return { done: !after, cursor: next };
    });
  },
});

export async function acceptStatementHistory(
  db: Database,
  actor: ActorContext,
  history: Selector | { continuation: string },
): Promise<z.infer<typeof statementHistoryOut>> {
  if ("continuation" in history) {
    const [pass] = await repositoryQueries(db)
      .select({ cursor: kernelPass.cursor })
      .from(kernelPass)
      .where(
        and(
          eq(kernelPass.name, historyScanPass.name),
          eq(kernelPass.key, history.continuation),
        ),
      );
    const request = scan.safeParse(pass?.cursor);
    if (!request.success || request.data.member !== actor.userId)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "No retained bank history selection matches this continuation.",
      );
    return {
      ...request.data.totals,
      continuation: request.data.after ? history.continuation : null,
    };
  }
  return householdWrite(db, async (tx) => {
    const {
      rows: [clock],
    } = await repositoryQueries(tx).execute<{ through: string }>(
      sql`SELECT clock_timestamp()::timestamp::text AS through`,
    );
    const request = {
      history,
      after: null,
      totals: { accepted: 0, alreadyBooked: 0, skipped: {} },
      through: clock!.through,
      member: actor.userId,
      client: actor.oauthClientId,
      channel: actor.channel,
    };
    const { after, ...counts } = await acceptPage(tx, actor, request);
    const continuation = after ? crypto.randomUUID() : null;
    if (continuation)
      await startPass(tx, historyScanPass, {
        key: continuation,
        cursor: { ...request, after, totals: counts },
      });
    return { ...counts, continuation };
  });
}

/** Recheck the head and reservation before paying for a classification. */
export async function readHistoryHead(
  db: Database,
  head: z.infer<typeof historyHead>,
) {
  const q = repositoryQueries(db);
  const [row] = await q
    .select({
      observation: {
        rawDescription: sourceTransactionRecord.rawDescription,
        merchant: sourceTransactionRecord.merchant,
        sourceCategory: sourceTransactionRecord.sourceCategory,
        statementDate: sourceTransactionRecord.statementDate,
        providerStatus: sourceTransactionRecord.providerStatus,
        providerAmount: sourceTransactionRecord.providerAmount,
      },
      identity: financialAccount.identity,
    })
    .from(sourceOccurrence)
    .innerJoin(
      sourceTransactionRecord,
      eq(sourceTransactionRecord.id, sourceOccurrence.currentObservationId),
    )
    .innerJoin(
      financialAccount,
      sql`${financialAccount.id}=${head.accountId}::uuid`,
    )
    .where(sql`${sourceOccurrence.id}=${head.occurrenceId}::uuid AND ${sourceTransactionRecord.id}=${head.observationId}::uuid
       AND ${notDeleted(sourceOccurrence)} AND ${notDeleted(sourceTransactionRecord)} AND ${notDeleted(financialAccount)}
       AND ${sourceOccurrence.withdrawnAt} IS NULL AND ${sourceOccurrence.supersededByOccurrenceId} IS NULL AND ${sourceOccurrence.disposition}=${"open"}
       AND ${sourceOccurrence.replacementObservationId} IS NULL
       AND NOT ${sourceOccurrenceHasUnresolvedHistory(sql`${sourceOccurrence.id}`, sql`${sourceOccurrence.acceptedTransactionId}`)}
       AND (SELECT kind FROM "Decision" WHERE subject=${"bank:" + head.occurrenceId} AND channel=${"rejection"} ORDER BY at DESC,id DESC LIMIT 1) IS DISTINCT FROM ${"reject"}
       AND ${sourceOccurrence.reviewState}=${"ready"} AND ${sourceOccurrence.acceptedTransactionId} IS NULL
       AND NOT EXISTS (SELECT 1 FROM "RecordKey" k WHERE k."scopeKind"='bankEvent' AND k."scopeKey"=${head.occurrenceId} AND k.entity=${"financialTransaction"})
       AND (SELECT value FROM "Decision" WHERE subject=${"bank:" + head.occurrenceId} AND channel=${"assignment"} AND slot=${"accept"}
         ORDER BY at DESC,id DESC LIMIT 1)=${JSON.stringify({ observationId: head.observationId, accountId: head.accountId })}::jsonb`);
  return row;
}

export async function historyWindowUsage(
  db: Database,
  feature: string,
  start: Date,
): Promise<number> {
  const result = await repositoryQueries(db).execute<{
    n: number;
  }>(sql`SELECT count(*)::int AS n FROM "Ask"
    WHERE feature=${feature} AND "createdAt">=${start.toISOString()}::timestamp`);
  return result.rows[0]!.n;
}
