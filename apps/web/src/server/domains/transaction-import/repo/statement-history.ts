import { auditChannelSchema, type ActorContext } from "@cubby/schemas/context";
import { userId } from "@cubby/schemas/identifiers";
import { STATEMENT_HISTORY_FAILURE_SCOPE } from "@cubby/schemas/kernel/background-work";
import {
  STATEMENT_HISTORY_PASS,
  statementHistorySelector,
  statementHistoryOut,
} from "@cubby/schemas/statement-decision";
import { shortcodeSchema, parseShortcodeFor } from "@cubby/shared";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { sourceOccurrenceHasUnresolvedHistory } from "~/server/db/computed/source-occurrence-history-sql";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { kernelPass } from "~/server/db/kernel-schema";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import { financialAccount, vendor } from "~/server/db/schema";
import { withinPostingDateWindow } from "~/server/domains/financial-transaction/policy/settlement-window";
import { matchStatementAccount } from "~/server/domains/financial-transaction/policy/statement-account";
import { FUNDED_STATEMENT_SPENDING } from "~/server/domains/financial-transaction/repo/purchase-event";
import { statementProviderAccountId } from "~/server/domains/transaction-import/policy/source-transaction-record-identity";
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
import { syncWorkItemsForScopes } from "~/server/kernel/work-item-projection";

const PAGE_SIZE = 32;
export const CLASSIFY_HISTORY = STATEMENT_HISTORY_PASS;
export const historyCursor = z.object({
  history: statementHistorySelector,
  selection: z.uuid(),
  drained: z.string().nullable(),
  active: z.uuid().nullable(),
  consecutiveFailures: z.int().nonnegative().optional(),
  stoppedError: z.string().optional(),
  failureWorkPublished: z.boolean().optional(),
  failed: z.record(z.string(), z.string()).optional(),
  evidenceWait: z.boolean().optional(),
  after: shortcodeSchema("sourceOccurrence").nullable(),
  totals: statementHistoryOut.omit({ continuation: true, preview: true }),
  through: z.string(),
  member: userId,
  client: z.string().nullable(),
  channel: auditChannelSchema,
});
type HistoryRow = {
  id: string;
  shortcode: string;
  head: string | null;
  source: string;
  descriptor: string;
  provider: string | null;
  providerData: unknown;
  date: string;
  amount: string;
  inRange: boolean;
  stopped: boolean;
  failed: boolean;
  account: string | null;
  assigned: boolean;
  booked: boolean;
  acceptedAccount: string | null;
  reason: string | null;
};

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
  const selectedDates = sql`true
    ${history.from ? sql`AND r."statementDate" >= ${history.from}::date` : sql``}
    ${history.to ? sql`AND r."statementDate" <= ${history.to}::date` : sql``}`;
  const readRows = (filter: SQL) =>
    q.execute<HistoryRow>(sql`
    SELECT o.id, o.shortcode, r.id AS head, r.source, r."accountDescriptor" AS descriptor,r."providerAccountId" AS provider, r."providerData" AS "providerData",r."statementDate" AS date, abs(r."providerAmountMinor")::text AS amount, (${selectedDates}) AS "inRange",
      p.cursor ? 'stoppedError' AND o.id::text > p.cursor->>'drained' AS stopped,
      coalesce((p.cursor->'failed') ? o.id::text,false) AS failed,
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
    LEFT JOIN "Pass" p ON p.name=${CLASSIFY_HISTORY} AND p.key=accepted.value->>'selection'
    LEFT JOIN LATERAL (SELECT d.id,d.value,d.kind FROM "Decision" d WHERE d.subject IN ('bank:' || o.id,'sourceOccurrence:' || o.id)
       AND d.channel=${"assignment"} AND d.slot='accountId' ORDER BY d.at DESC,d.id DESC LIMIT 1) account ON account.kind <> ${"release"}
    WHERE ${notDeleted("o")} AND o."createdAt" <= ${through}::timestamp AND (r.id IS NULL OR r."createdAt" <= ${through}::timestamp)
    ${filter}`);
  const rows =
    await readRows(sql`AND (${selectedDates}) ${after ? sql`AND o.shortcode > ${after}` : sql``}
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
    date: string;
    source: string;
    amount: string;
  }[] = [];
  let alreadyBooked = request.totals.alreadyBooked;
  function resolveAccount(row: HistoryRow) {
    let account = roster.find(
      (a) => a.id === row.account || a.shortcode === row.account,
    );
    if (!account && !row.assigned && row.head) {
      const evidence = {
        source: row.source,
        descriptor: row.descriptor,
        providerAccountId: statementProviderAccountId(
          row.source,
          row.provider,
          row.providerData,
        ),
        date: row.date,
      };
      const match = matchStatementAccount(evidence, roster, {
        recoverDescriptor: true,
      });
      if (match.kind === "matched") account = match.account;
    }
    return account;
  }
  function skipReason(row: HistoryRow, accountId?: string) {
    if (
      row.reason === "already_accepted" &&
      (row.failed ||
        row.stopped ||
        (row.acceptedAccount && row.acceptedAccount !== accountId))
    )
      return null;
    return row.reason;
  }
  for (const row of page) {
    const account = resolveAccount(row);
    if ("accountId" in history && account?.shortcode !== history.accountId)
      continue;
    if (
      row.booked &&
      !(
        row.failed &&
        row.reason === "already_accepted" &&
        row.acceptedAccount === account?.id
      )
    ) {
      alreadyBooked++;
      continue;
    }
    const reason =
      skipReason(row, account?.id) ?? (!account ? "unresolved_account" : null);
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
      date: row.date,
      source: row.source,
      amount: row.amount,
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
            selectionCollisions: 0,
            otherSourceWithin3Days: 0,
            otherSourceBeyond3Days: 0,
            waitingForEvidence: 0,
          },
        ]),
    );
    const previewHeads = sql`jsonb_to_recordset(${JSON.stringify(heads)}::jsonb)
      AS h("occurrenceId" uuid, "accountId" uuid, source text, date date, amount bigint)`;
    const nearby = await readRows(sql`AND EXISTS (
      SELECT 1 FROM ${previewHeads} WHERE r."providerAmountMinor" IN (h.amount,-h.amount)
      AND r."statementDate" BETWEEN h.date-7 AND h.date+7)`);
    const peers = [];
    for (const row of nearby.rows) {
      if (!row.head || row.booked) continue;
      const account = resolveAccount(row);
      if (!account) continue;
      const pending =
        row.reason === "already_accepted" &&
        !row.failed &&
        !row.stopped &&
        (!row.acceptedAccount || row.acceptedAccount === account.id);
      if (pending || (row.inRange && !skipReason(row, account.id)))
        peers.push({ row, accountId: account.id });
    }
    // A booked peer may lie outside the selector's date range or have a different
    // statement date than the transaction it owns. Compare the live ledger date.
    const booked = await q.execute<{ id: string }>(sql`
      SELECT h."occurrenceId" AS id FROM ${previewHeads} WHERE EXISTS (
        SELECT 1 FROM "FinancialTransaction" t
        WHERE ${notDeleted("t")} AND t."accountId"=h."accountId" AND t."amountMinor" IN (h.amount,-h.amount)
          AND abs(coalesce(t."transactionDate",t."postedDate")-h.date) BETWEEN 4 AND 7
          AND EXISTS (
            SELECT 1 FROM "SourceOccurrence" o WHERE ${notDeleted("o")}
              AND o."withdrawnAt" IS NULL AND o."supersededByOccurrenceId" IS NULL
              AND o.source<>h.source AND (o."acceptedTransactionId"=t.id OR EXISTS (
                SELECT 1 FROM "RecordKey" k WHERE k."scopeKind"='bankEvent' AND k."scopeKey"=o.id::text
                  AND k.entity=${"financialTransaction"} AND k."entityId"=t.id
                  AND k."mergedAt" IS NULL AND k."rejectedAt" IS NULL))))`);
    const bookedBeyond = new Set(booked.rows.map((row) => row.id));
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
      const head = heads[index]!;
      const counts = accounts[head.code]!;
      const matches = peers.filter(
        ({ row, accountId }) =>
          row.id !== head.occurrenceId &&
          accountId === head.accountId &&
          row.amount === head.amount,
      );
      const near = matches.filter(({ row }) =>
        withinPostingDateWindow(head.date, row.date),
      );
      const beyond =
        bookedBeyond.has(head.occurrenceId) ||
        matches.some(
          ({ row }) =>
            row.source !== head.source &&
            !withinPostingDateWindow(head.date, row.date) &&
            withinPostingDateWindow(head.date, row.date, 7),
        );
      if (near.length) counts.selectionCollisions++;
      if (near.some(({ row }) => row.source !== head.source))
        counts.otherSourceWithin3Days++;
      if (beyond) counts.otherSourceBeyond3Days++;
      counts.wouldAccept++;
      if (desired.attachments?.length) counts.provenCopies++;
      else if (
        desired.gaps.some((g) =>
          g.actions?.some((action) => action.kind === "same"),
        )
      )
        counts.duplicateHolds++;
      else if (near.length || beyond) continue;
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
  if (heads.length) {
    const keys = heads.map((head) => head.occurrenceId);
    await q.execute(sql`DELETE FROM "ScopeState"
      WHERE "scopeKind" = ${STATEMENT_HISTORY_FAILURE_SCOPE}
        AND "scopeKey" = ANY(${textArrayParam(keys)})
        AND rules = 'work-publication'`);
    await syncWorkItemsForScopes(
      q,
      keys.map((key) => ({ kind: STATEMENT_HISTORY_FAILURE_SCOPE, key })),
    );
  }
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
const openHistoryWork = (cursor: Scan) => sql`
    SELECT o.id,k."entityId" AS charge FROM "Decision" d
    JOIN "SourceOccurrence" o ON d.subject='bank:' || o.id AND ${notDeleted("o")}
    LEFT JOIN "RecordKey" k ON k."scopeKind"='bankEvent' AND k."scopeKey"=o.id::text AND k.entity=${"financialTransaction"}
    LEFT JOIN "ScopeState" s ON s."scopeKind"='purchaseEvent' AND s."scopeKey"=k."entityId"::text
    WHERE d.channel=${"assignment"} AND d.slot=${"accept"} AND d.value->>'selection'=${cursor.selection}
      AND NOT (${JSON.stringify(cursor.failed ?? {})}::jsonb ? o.id::text)
      AND d.value->>'observationId'=o."currentObservationId"::text AND o."withdrawnAt" IS NULL
      AND o."supersededByOccurrenceId" IS NULL AND o.disposition=${"open"}
      AND NOT EXISTS (SELECT 1 FROM "Decision" newer WHERE newer.subject=d.subject AND newer.channel=d.channel
        AND newer.slot=d.slot AND (newer.at,newer.id)>(d.at,d.id))
      AND ((k."entityId" IS NULL AND o."acceptedTransactionId" IS NULL)
        OR (k.minted AND k."mergedAt" IS NULL AND k."rejectedAt" IS NULL
          AND (s."scopeKey" IS NULL OR s."firstGap"=${FUNDED_STATEMENT_SPENDING})))`;

export async function remainingHistoryWork(db: Database, cursor: Scan) {
  const result = await repositoryQueries(db).execute<{
    id: string;
    booked: boolean;
  }>(sql`SELECT id, charge IS NOT NULL AS booked FROM (${openHistoryWork(cursor)}) work
    ORDER BY booked DESC,id LIMIT 1`);
  return result.rows[0];
}

/** A finished selection completes the Run its Pass carries, if any. */
export async function finishStatementHistoryRun(
  db: Database,
  selection: string,
) {
  await repositoryQueries(db).execute(sql`
    UPDATE "Run" r SET status=${"completed"}, "failureCode"=NULL, "dispatchError"=NULL,
      "endedAt"=now(), "updatedAt"=now()
    FROM "Pass" p WHERE p.name=${CLASSIFY_HISTORY} AND p.key=${selection} AND r.id=p."runId"
      AND r.status IN (${"running"}, ${"paused_auth"})`);
}

/** A retained source reservation survives deletion, merge and replay. Only
 * newly minted transactions can owe spending work to their selection. */
export async function historyBooking(db: Database, occurrenceId: string) {
  const result = await repositoryQueries(db).execute<{
    charge: string | null;
  }>(sql`
    SELECT CASE WHEN k.minted AND k."mergedAt" IS NULL AND k."rejectedAt" IS NULL
      AND (s."scopeKey" IS NULL OR s."firstGap"=${FUNDED_STATEMENT_SPENDING})
      THEN k."entityId" END AS charge
    FROM "SourceOccurrence" o LEFT JOIN "RecordKey" k ON k."scopeKind"='bankEvent'
      AND k."scopeKey"=o.id::text AND k.entity=${"financialTransaction"}
    LEFT JOIN "ScopeState" s ON s."scopeKind"='purchaseEvent' AND s."scopeKey"=k."entityId"::text
    WHERE o.id=${occurrenceId}::uuid AND (o."acceptedTransactionId" IS NOT NULL OR k."entityId" IS NOT NULL)`);
  return result.rows[0];
}

/** Restore the open failures from the selection cursor without revisiting a bank record. */
export async function publishHistoryFailures(db: Database, cursor: Scan) {
  const q = repositoryQueries(db);
  const inserted = await q.execute<{ scopeKey: string }>(sql`
    WITH selections AS (
      SELECT ${cursor.selection}::text AS key, ${JSON.stringify(cursor)}::jsonb AS cursor, now() AS at
    ), owed AS (
      SELECT DISTINCT ON (o.id) o.id::text AS key, s.at,
        coalesce(s.cursor->'failed'->>o.id::text, s.cursor->>'stoppedError') AS reason
      FROM selections s
      JOIN "Decision" d ON d.value->>'selection' = s.key AND d.slot = ${"accept"} AND d.channel = ${"assignment"}
      JOIN "SourceOccurrence" o ON d.subject = 'bank:' || o.id
      WHERE ${notDeleted("o")} AND o."withdrawnAt" IS NULL AND o."supersededByOccurrenceId" IS NULL
        AND o.disposition = ${"open"}
        AND NOT EXISTS (SELECT FROM "Decision" n WHERE n.subject=d.subject AND n.slot=d.slot
          AND n.channel=d.channel AND (n.at,n.id)>(d.at,d.id))
        AND ((s.cursor->'failed') ? o.id::text OR (
          s.cursor ? 'stoppedError' AND o.id::text > s.cursor->>'drained'
          AND o."acceptedTransactionId" IS NULL AND NOT EXISTS (
            SELECT FROM "RecordKey" k WHERE k."scopeKind"='bankEvent' AND k."scopeKey"=o.id::text
              AND k.entity=${"financialTransaction"}
          )
        ))
        AND NOT EXISTS (SELECT FROM "ScopeState" published WHERE published."scopeKind" = ${STATEMENT_HISTORY_FAILURE_SCOPE}
          AND published."scopeKey" = o.id::text)
      ORDER BY o.id, d.at DESC, d.id DESC
    )
    INSERT INTO "ScopeState" ("scopeKind", "scopeKey", version, rules, stage, "nextActor", "firstGap", gaps, "reconciledAt")
    SELECT ${STATEMENT_HISTORY_FAILURE_SCOPE}, key, 1, 'work-publication', ${"waiting"}, 'source:statement reconciliation', reason,
      jsonb_build_array(jsonb_build_object(
        'kind', ${"evidence"}::text, 'actor', 'source:statement reconciliation', 'workClass', ${"evidence_wait"}::text,
        'input', reason, 'since', to_char(at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'until', NULL,
        'actions', '[]'::jsonb, 'inputHash', NULL
      )), at
    FROM owed
    ON CONFLICT ("scopeKind", "scopeKey") DO NOTHING
    RETURNING "scopeKey"
  `);
  if (inserted.rows.length)
    await syncWorkItemsForScopes(
      q,
      inserted.rows.map((row) => ({
        kind: STATEMENT_HISTORY_FAILURE_SCOPE,
        key: row.scopeKey,
      })),
    );
}

/** A completed selection can retain open failures even though it will not run again. */
export async function recoverHistoryPublications(db: Database) {
  await repositoryTransactionDatabase(db, async (tx) => {
    const q = repositoryQueries(tx);
    const { rows } = await q.execute<{ key: string; cursor: unknown }>(sql`
      SELECT key, cursor FROM "Pass" WHERE name=${CLASSIFY_HISTORY} AND "cancelledAt" IS NULL
        AND (cursor ? 'stoppedError' OR cursor->'failed' <> '{}'::jsonb)
        AND NOT (cursor @> '{"failureWorkPublished":true}'::jsonb)
        AND NOT coalesce("claimDeadline" > now(), false)
      ORDER BY key LIMIT 1 FOR NO KEY UPDATE SKIP LOCKED
    `);
    const row = rows[0];
    if (!row) return;
    await publishHistoryFailures(tx, historyCursor.parse(row.cursor));
    await q.execute(sql`UPDATE "Pass" SET cursor=cursor || '{"failureWorkPublished":true}'::jsonb
      WHERE name=${CLASSIFY_HISTORY} AND key=${row.key}`);
  });
}

/** Return an interrupted selection to the exact retained occurrence. Its
 * earlier forward cursor and unrelated failure receipts remain in force. */
export async function resumeInterruptedHistory(db: Database) {
  const q = repositoryQueries(db);
  const deleted = await q.execute<{ scopeKey: string }>(sql`
    WITH interrupted AS (
      SELECT p.key, candidate.id, candidate.error
      FROM "Pass" p CROSS JOIN LATERAL (
        SELECT f.key AS id, f.value AS error FROM jsonb_each_text(p.cursor->'failed') f
        JOIN "SourceOccurrence" o ON o.id = CASE WHEN pg_input_is_valid(f.key, ${"uuid"}) THEN f.key::uuid END AND ${notDeleted("o")}
        JOIN "Ask" a ON a."inputHash" = split_part(f.value, ' ', 5)
        JOIN "AskScope" s ON s."askId" = a.id AND s."scopeKind" = ${"pass"}
          AND s."scopeKey" = p.name || ':' || p.key
        JOIN LATERAL (SELECT d.kind, d.value FROM "Decision" d WHERE d.subject = 'bank:' || f.key
          AND d.channel = ${"assignment"} AND d.slot = ${"accept"} ORDER BY d.at DESC, d.id DESC LIMIT 1) accepted
          ON accepted.kind = ${"set"} AND accepted.value->>'selection' = p.key
          AND accepted.value->>'observationId' = o."currentObservationId"::text
        WHERE f.value IN ('The ' || a.feature || ' call for ' || a."inputHash" || ' went out and its outcome is unknown.',
          'The ' || a.feature || ' call for ' || a."inputHash" || ' went out and its outcome is unknown; it is not sent again automatically.')
          AND o.disposition = ${"open"} AND o."withdrawnAt" IS NULL AND o."supersededByOccurrenceId" IS NULL
          AND o."replacementObservationId" IS NULL AND o."acceptedTransactionId" IS NULL
          AND NOT EXISTS (SELECT FROM "RecordKey" k WHERE k."scopeKind"='bankEvent' AND k."scopeKey"=f.key AND k.entity=${"financialTransaction"})
        ORDER BY f.key LIMIT 1
      ) candidate
      WHERE p.name = ${CLASSIFY_HISTORY} AND p.cursor ? ${"failed"} AND p.cursor->>'active' IS NULL
        AND p."cancelledAt" IS NULL AND p."claimToken" IS NULL
      FOR UPDATE OF p SKIP LOCKED
    ), resumed AS (
    UPDATE "Pass" p SET cursor = (CASE WHEN p.cursor->>'stoppedError' = 'Selection stopped after five consecutive row failures: ' || i.error
        THEN p.cursor - 'stoppedError' ELSE p.cursor END - 'evidenceWait')
        || jsonb_build_object('active', i.id, 'failed', (p.cursor->'failed') - i.id, 'consecutiveFailures', 0),
      "doneAt" = NULL, "waitCause" = NULL, "availableAt" = now(), "wakeVersion" = p."wakeVersion" + 1
    FROM interrupted i WHERE p.name = ${CLASSIFY_HISTORY} AND p.key = i.key
    RETURNING i.id
    )
    DELETE FROM "ScopeState" s USING resumed
    WHERE s."scopeKind" = ${STATEMENT_HISTORY_FAILURE_SCOPE} AND s."scopeKey" = resumed.id
      AND s.rules = 'work-publication'
    RETURNING s."scopeKey"`);
  if (deleted.rows.length)
    await syncWorkItemsForScopes(
      q,
      deleted.rows.map((row) => ({
        kind: STATEMENT_HISTORY_FAILURE_SCOPE,
        key: row.scopeKey,
      })),
    );
}
