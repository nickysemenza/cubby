import { auditChannelSchema, type ActorContext } from "@cubby/schemas/context";
import { userId } from "@cubby/schemas/identifiers";
import {
  STATEMENT_HISTORY_PASS,
  statementHistorySelector,
  statementHistoryOut,
} from "@cubby/schemas/statement-decision";
import { shortcodeSchema, parseShortcodeFor } from "@cubby/shared";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { sourceOccurrenceHasUnresolvedHistory } from "~/server/db/computed/source-occurrence-history-sql";
import { notDeleted } from "~/server/db/helpers/predicates";
import { kernelPass } from "~/server/db/kernel-schema";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import {
  financialAccount,
  financialTransaction,
  vendor,
} from "~/server/db/schema";
import { matchStatementAccount } from "~/server/domains/financial-transaction/policy/statement-account";
import { descriptorAcceptedTransactions } from "~/server/domains/financial-transaction/repo/money-read-indexes";
import { statementAcceptance } from "~/server/domains/transaction-import/repo/statement-decisions";
import { createAppError } from "~/server/errors/app-error";
import {
  decide,
  inspectScopes,
  householdWrite,
  startPass,
  type DecisionInput,
} from "~/server/kernel/api";
import { withScopeWorkClass } from "~/server/kernel/context";

const PAGE_SIZE = 32;
export const CLASSIFY_HISTORY = STATEMENT_HISTORY_PASS;
export const historyCursor = z.object({
  history: statementHistorySelector,
  selection: z.uuid(),
  drained: z.string().nullable(),
  active: z.uuid().nullable(),
  window: z.string().nullable(),
  used: z.int(),
  evidenceWait: z.boolean().optional(),
  after: shortcodeSchema("sourceOccurrence").nullable(),
  totals: statementHistoryOut.omit({ continuation: true, preview: true }),
  through: z.string(),
  member: userId,
  client: z.string().nullable(),
  channel: auditChannelSchema,
});
type Selector = z.infer<typeof statementHistorySelector>;
type Scan = z.infer<typeof historyCursor>;
/** Keyset pages examine only heads retained when the member requested the scan. */
export async function acceptPage(
  tx: Database,
  actor: ActorContext,
  request: Scan,
) {
  const q = repositoryQueries(tx);
  const { history, after, through } = request;
  const rows = await q.execute<{
    id: string;
    shortcode: string;
    head: string | null;
    source: string;
    descriptor: string;
    provider: string | null;
    date: string;
    account: string | null;
    assigned: boolean;
    booked: boolean;
    acceptedAccount: string | null;
    reason: string | null;
  }>(sql`
    SELECT o.id, o.shortcode, r.id AS head, r.source, r."accountDescriptor" AS descriptor,r."providerAccountId" AS provider,r."statementDate" AS date,
      CASE WHEN account.id IS NULL THEN o."accountId"::text ELSE account.value #>> '{}' END AS account,
      account.id IS NOT NULL AS assigned, accepted.value->>'accountId' AS "acceptedAccount",
      (o."acceptedTransactionId" IS NOT NULL OR EXISTS(SELECT 1 FROM "RecordKey" rk WHERE rk."scopeKind"='bankEvent' AND rk."scopeKey"=o.id::text AND rk.entity=${"financialTransaction"})) AS booked,
      CASE WHEN o."withdrawnAt" IS NOT NULL THEN 'withdrawn'
        WHEN o."supersededByOccurrenceId" IS NOT NULL OR o."replacementObservationId" IS NOT NULL THEN ${"superseded"}
        WHEN o.disposition <> ${"open"} THEN o.disposition
        WHEN o."reviewState" <> ${"ready"} THEN o."reviewState"
        WHEN r.id IS NULL THEN 'no_current_observation'

        WHEN (SELECT d.kind FROM "Decision" d WHERE d.subject='bank:' || o.id AND d.channel=${"rejection"} ORDER BY d.at DESC,d.id DESC LIMIT 1)=${"reject"} THEN ${"rejected"}
        WHEN ${sourceOccurrenceHasUnresolvedHistory(sql`o.id`, sql`o."acceptedTransactionId"`)} THEN ${"ownership_conflict"}
        WHEN NOT EXISTS (SELECT 1 FROM "EvidenceBinding" b WHERE b."scopeKind"='bankEvent' AND b."scopeKey"=o.id::text AND b.basis=${"baseline"}
          AND b."eventKey"='baseline:empty:bankEvent:' || o.id) THEN 'not_deferred_history'
        WHEN accepted.kind=${"set"} AND (accepted.value='true'::jsonb OR accepted.value->>'observationId'=r.id::text) THEN 'already_accepted'
        END AS reason
    FROM "SourceOccurrence" o LEFT JOIN "SourceTransactionRecord" r ON r.id=o."currentObservationId" AND r."occurrenceId"=o.id AND ${notDeleted("r")}
    LEFT JOIN LATERAL (SELECT d.kind, d.value FROM "Decision" d WHERE d.subject='bank:' || o.id
      AND d.channel=${"assignment"} AND d.slot=${"accept"} ORDER BY d.at DESC,d.id DESC LIMIT 1) accepted ON true
    LEFT JOIN LATERAL (SELECT d.id,d.value FROM "Decision" d WHERE d.subject IN ('bank:' || o.id,'sourceOccurrence:' || o.id)
       AND d.channel=${"assignment"} AND d.slot='accountId' ORDER BY d.at DESC,d.id DESC LIMIT 1) account ON true
    WHERE ${notDeleted("o")} AND o."createdAt" <= ${through}::timestamp AND (r.id IS NULL OR r."createdAt" <= ${through}::timestamp)
      ${after ? sql`AND o.shortcode > ${after}` : sql``}
      ${history.from ? sql`AND r."statementDate" >= ${history.from}::date` : sql``}
      ${history.to ? sql`AND r."statementDate" <= ${history.to}::date` : sql``}
    ORDER BY o.shortcode LIMIT ${PAGE_SIZE + 1}`);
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
  const heads: {
    occurrenceId: string;
    observationId: string;
    accountId: string;
    code: string;
  }[] = [];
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
    const reason =
      (row.reason === "already_accepted" &&
      row.acceptedAccount &&
      row.acceptedAccount !== account?.id
        ? null
        : row.reason) ?? (!account ? "unresolved_account" : null);
    if (reason || !account || !row.head) {
      const key = reason ?? "no_current_observation";
      skipped[key] = (skipped[key] ?? 0) + 1;
      continue;
    }
    const head = {
      occurrenceId: row.id,
      observationId: row.head,
      accountId: account.id,
      code: account.shortcode,
    };
    decisions.push(
      statementAcceptance(row.id, {
        observationId: row.head,
        accountId: account.id,
        selection: request.selection,
      }),
    );
    heads.push(head);
  }
  const next =
    rows.rows.length > PAGE_SIZE
      ? parseShortcodeFor("sourceOccurrence", page.at(-1)!.shortcode)
      : null;
  if (history.preview) {
    // Kind cannot change duplicate identity. Supply it only to the read-only
    // simulation so a missing classifier answer cannot hide a duplicate.
    const accounts: NonNullable<
      z.infer<typeof statementHistoryOut>["preview"]
    >["accounts"] = Object.fromEntries(
      roster
        .filter(
          (a) => !("accountId" in history) || a.shortcode === history.accountId,
        )
        .map((a) => [
          a.shortcode,
          {
            wouldAccept: 0,
            provenCopies: 0,
            duplicateHolds: 0,
            newBookings: 0,
            waitingForEvidence: 0,
          },
        ]),
    );
    const assignments = new Map(
      heads.map((h) => [
        `bank:${h.occurrenceId}`,
        new Map(
          Object.entries({
            accept: { observationId: h.observationId, accountId: h.accountId },
            kind: "other",
          }).map(
            ([slot, value]) =>
              [
                slot,
                {
                  id: h.observationId,
                  at: new Date(through),
                  kind: "set" as const,
                  value,
                  values: [],
                },
              ] as const,
          ),
        ),
      ]),
    );
    const inspected = await inspectScopes(
      tx,
      "bankEvent",
      heads.map((h) => h.occurrenceId),
      assignments,
    );
    for (const [index, { desired }] of inspected.entries()) {
      const code = heads[index]!.code;
      const counts = accounts[code]!;
      counts.wouldAccept++;
      if (desired.attachments?.length) counts.provenCopies++;
      else if (
        desired.gaps.some((g) =>
          g.actions?.some((action) => action.kind === "same"),
        )
      )
        counts.duplicateHolds++;
      else if (desired.records.length) counts.newBookings++;
      else counts.waitingForEvidence++;
    }
    return {
      after: next,
      accepted: 0,
      alreadyBooked,
      skipped,
      preview: { accounts, nextAfter: next },
    };
  }
  await withScopeWorkClass(true, () => decide(tx, actor, decisions));
  return {
    accepted: request.totals.accepted + heads.length,
    alreadyBooked,
    skipped,
    after: next,
  };
}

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
          eq(kernelPass.name, CLASSIFY_HISTORY),
          eq(kernelPass.key, history.continuation),
        ),
      );
    const request = historyCursor.safeParse(pass?.cursor);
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
  const select = async (tx: Database) => {
    const {
      rows: [clock],
    } = await repositoryQueries(tx).execute<{ through: string }>(
      sql`SELECT clock_timestamp()::timestamp::text AS through`,
    );
    const request = {
      history,
      after: history.previewAfter ?? null,
      selection: crypto.randomUUID(),
      drained: null,
      active: null,
      window: null,
      used: 0,
      totals: { accepted: 0, alreadyBooked: 0, skipped: {} },
      through: clock!.through,
      member: actor.userId,
      client: actor.oauthClientId,
      channel: actor.channel,
    };
    const { after, ...counts } = await acceptPage(tx, actor, request);
    if (history.preview) return { ...counts, continuation: null };
    const continuation = after ? request.selection : null;
    if (after || counts.accepted)
      await startPass(tx, CLASSIFY_HISTORY, {
        key: request.selection,
        cursor: {
          ...request,
          after,
          totals: {
            accepted: counts.accepted,
            alreadyBooked: counts.alreadyBooked,
            skipped: counts.skipped,
          },
        },
      });
    return { ...counts, continuation };
  };
  return history.preview
    ? repositoryTransactionDatabase(db, select, {
        isolationLevel: "repeatable read",
        accessMode: "read only",
      })
    : householdWrite(db, select);
}

/** Keyset enumeration uses the immutable membership recorded by the acceptance writer. */
export async function nextHistoryOccurrence(db: Database, cursor: Scan) {
  const result = await repositoryQueries(db).execute<{ id: string }>(sql`
    SELECT substr(d.subject,6) AS id FROM "Decision" d WHERE d.channel=${"assignment"} AND d.slot=${"accept"}
    AND d.value->>'selection'=${cursor.selection}
    ${cursor.drained ? sql`AND d.subject > ${"bank:" + cursor.drained}` : sql``}
    ORDER BY d.subject LIMIT 1`);
  return result.rows[0]?.id;
}

/** A member may distinguish a held charge after the forward cursor passed it.
 * Keep that selection available to fund its eventual Purchase work. Recheck
 * the set once per window without re-claiming individual held occurrences. */
export async function remainingHistoryWork(db: Database, selection: string) {
  const result = await repositoryQueries(db).execute<{
    id: string;
    booked: boolean;
  }>(sql`
    SELECT o.id,k.minted IS TRUE AS booked FROM "Decision" d
    JOIN "SourceOccurrence" o ON d.subject='bank:' || o.id AND ${notDeleted("o")}
    LEFT JOIN "RecordKey" k ON k."scopeKind"='bankEvent' AND k."scopeKey"=o.id::text AND k.entity=${"financialTransaction"}
    LEFT JOIN "ScopeState" s ON s."scopeKind"='purchaseEvent' AND s."scopeKey"=k."entityId"::text
    WHERE d.channel=${"assignment"} AND d.slot=${"accept"} AND d.value->>'selection'=${selection}
      AND d.value->>'observationId'=o."currentObservationId"::text AND o."withdrawnAt" IS NULL
      AND o."supersededByOccurrenceId" IS NULL AND o.disposition=${"open"}
      AND NOT EXISTS (SELECT 1 FROM "Decision" newer WHERE newer.subject=d.subject AND newer.channel=d.channel
        AND newer.slot=d.slot AND (newer.at,newer.id)>(d.at,d.id))
      AND ((k."entityId" IS NULL AND o."acceptedTransactionId" IS NULL)
        OR (k.minted AND k."mergedAt" IS NULL AND k."rejectedAt" IS NULL
          AND (s."scopeKey" IS NULL OR s."firstGap"=${"Funded statement spending evidence"})))
    ORDER BY booked DESC,o.id LIMIT 1`);
  return result.rows[0];
}

export async function historyWindowUsage(db: Database, window: string) {
  const result = await repositoryQueries(db).execute<{ n: number }>(sql`
    SELECT coalesce(sum((cursor->>'used')::int),0)::int AS n FROM "Pass"
    WHERE name=${CLASSIFY_HISTORY} AND cursor->>'window'=${window}`);
  return result.rows[0]!.n;
}

export async function historyTransaction(db: Database, occurrenceId: string) {
  const result = await repositoryQueries(db).execute<{ id: string }>(sql`
    SELECT "entityId" AS id FROM "RecordKey" WHERE "scopeKind"='bankEvent' AND "scopeKey"=${occurrenceId}
    AND entity=${"financialTransaction"} AND minted AND "mergedAt" IS NULL AND "rejectedAt" IS NULL`);
  return result.rows[0]?.id;
}
