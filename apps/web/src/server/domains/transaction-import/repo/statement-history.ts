import { auditChannelSchema, type ActorContext } from "@cubby/schemas/context";
import { parseEntityId, userId } from "@cubby/schemas/identifiers";
import { STATEMENT_HISTORY_FAILURE_SCOPE } from "@cubby/schemas/kernel/background-work";
import { askState } from "@cubby/schemas/kernel/machinery";
import {
  STATEMENT_HISTORY_PASS,
  statementHistorySelector,
  statementHistoryOut,
} from "@cubby/schemas/statement-decision";
import { shortcodeSchema, parseShortcodeFor } from "@cubby/shared";
import { createLogger } from "@cubby/worker-tracing";
import { eq, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { sourceOccurrenceHasUnresolvedHistory } from "~/server/db/computed/source-occurrence-history-sql";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { statementHistorySelection } from "~/server/db/kernel-schema";
import {
  repositoryAfterCommit,
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import {
  financialAccount,
  sourceTransactionRecord,
  vendor,
} from "~/server/db/schema";
import { withinPostingDateWindow } from "~/server/domains/financial-transaction/policy/settlement-window";
import { matchStatementAccount } from "~/server/domains/financial-transaction/policy/statement-account";
import { FUNDED_STATEMENT_SPENDING } from "~/server/domains/purchase-money/repo/purchase-event";
import { statementProviderAccountId } from "~/server/domains/transaction-import/policy/source-transaction-record-identity";
import { statementAcceptance } from "~/server/domains/transaction-import/repo/statement-decisions";
import { createAppError } from "~/server/errors/app-error";
import {
  decide,
  inspectScopes,
  householdWrite,
  scheduleMachineryPass,
} from "~/server/kernel/api";
import { withScopeWorkClass } from "~/server/kernel/context";
import type { DecisionInput } from "~/server/kernel/declare";
import { syncWorkItemsForScopes } from "~/server/kernel/work-item-projection";
import { wakeMachineryPasses } from "~/server/machinery/client";

const log = createLogger("statement-history");
const PAGE_SIZE = 32;
export const CLASSIFY_HISTORY = STATEMENT_HISTORY_PASS;
const CLASSIFY_HISTORY_KEY = "default";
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
  evidenceWaitUntil: z.iso.datetime().optional(),
  after: shortcodeSchema("sourceTransactionRecord").nullable(),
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
    // includes-merged-record-key -- statement history treats occurrences with a merged RecordKey as booked
    q.execute<HistoryRow>(sql`
    SELECT o.id, o.shortcode, r.id AS head, r.source, r."accountDescriptor" AS descriptor,r."providerAccountId" AS provider, r."providerData" AS "providerData",r."statementDate" AS date, abs(r."providerAmountMinor")::text AS amount, (${selectedDates}) AS "inRange",
      p.cursor ? 'stoppedError' AND o.id::text > p.cursor->>'drained' AS stopped,
      coalesce((p.cursor->'failed') ? o.id::text,false) AS failed,
      CASE WHEN account.id IS NULL THEN o."accountId"::text ELSE account.value #>> '{}' END AS account,
      account.id IS NOT NULL AS assigned, accepted.value->>'accountId' AS "acceptedAccount",
      (o."acceptedTransactionId" IS NOT NULL OR EXISTS(SELECT 1 FROM "RecordKey" rk WHERE rk."scopeKind"='bankEvent' AND rk."scopeKey"=o.id::text AND rk.entity=${"financialTransaction"})) AS booked,
      CASE WHEN o."withdrawnAt" IS NOT NULL THEN 'withdrawn'
        WHEN o."supersededByEventId" IS NOT NULL OR o."replacementObservationId" IS NOT NULL THEN ${"superseded"}
        WHEN o.disposition <> ${"open"} THEN o.disposition
        WHEN o."reviewState" <> ${"ready"} THEN o."reviewState"
        WHEN r.id IS NULL THEN 'no_current_observation'

        WHEN (SELECT d.kind FROM "Decision" d WHERE d.subject='bank:' || o.id AND d.channel=${"rejection"} ORDER BY d.at DESC,d.id DESC LIMIT 1)=${"reject"} THEN ${"rejected"}
        WHEN ${sourceOccurrenceHasUnresolvedHistory(sql`o.id`, sql`o."acceptedTransactionId"`)} THEN ${"ownership_conflict"}
        WHEN NOT EXISTS (SELECT 1 FROM "EvidenceBinding" b WHERE b."scopeKind"='bankEvent' AND b."scopeKey"=o.id::text AND b.basis=${"baseline"}
          AND b."eventKey"='baseline:empty:bankEvent:' || o.id) THEN 'not_deferred_history'
        WHEN accepted.kind=${"set"} AND (accepted.value='true'::jsonb OR accepted.value->>'observationId'=r.id::text) THEN 'already_accepted'
        END AS reason
    FROM "SourceTransactionRecord" o LEFT JOIN "SourceTransactionRecord" r ON r.id=o."currentObservationId" AND r."eventId"=o.id AND ${notDeleted("r")}
    LEFT JOIN LATERAL (SELECT d.kind, d.value FROM "Decision" d WHERE d.subject='bank:' || o.id
      AND d.channel=${"assignment"} AND d.slot=${"accept"} ORDER BY d.at DESC,d.id DESC LIMIT 1) accepted ON true
    LEFT JOIN "StatementHistorySelection" p
      ON p.selection = CASE WHEN pg_input_is_valid(accepted.value->>'selection', 'uuid') THEN (accepted.value->>'selection')::uuid END
    LEFT JOIN LATERAL (SELECT d.id,d.value,d.kind FROM "Decision" d WHERE d.subject IN ('bank:' || o.id,'sourceTransactionRecord:' || o.id)
       AND d.channel=${"assignment"} AND d.slot='accountId' ORDER BY d.at DESC,d.id DESC LIMIT 1) account ON account.kind <> ${"release"}
    WHERE o.id=o."eventId" AND o."retiredAt" IS NULL AND o."createdAt" <= ${through}::timestamp AND (r.id IS NULL OR r."createdAt" <= ${through}::timestamp)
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
      ? parseShortcodeFor("sourceTransactionRecord", page.at(-1)!.shortcode)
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
      -- includes-deleted: anchor event lifecycle uses retiredAt
      SELECT h."occurrenceId" AS id FROM ${previewHeads} WHERE EXISTS (
        SELECT 1 FROM "FinancialTransaction" t
        WHERE ${notDeleted("t")} AND t."accountId"=h."accountId" AND t."amountMinor" IN (h.amount,-h.amount)
          AND abs(coalesce(t."transactionDate",t."postedDate")-h.date) BETWEEN 4 AND 7
          -- includes-deleted: anchor event lifecycle uses retiredAt
          AND EXISTS (
            SELECT 1 FROM "SourceTransactionRecord" o WHERE o.id=o."eventId" AND o."retiredAt" IS NULL
              AND o."withdrawnAt" IS NULL AND o."supersededByEventId" IS NULL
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

async function scheduleStatementHistorySingleton(db: Database): Promise<void> {
  await scheduleMachineryPass(db, CLASSIFY_HISTORY, {
    key: CLASSIFY_HISTORY_KEY,
    revive: true,
  });
  await repositoryAfterCommit(
    db,
    async () => {
      await wakeMachineryPasses([
        { name: CLASSIFY_HISTORY, key: CLASSIFY_HISTORY_KEY },
      ]);
    },
    `${CLASSIFY_HISTORY}:wake`,
  );
}

export async function acceptStatementHistory(
  db: Database,
  actor: ActorContext,
  history: Selector | { continuation: string },
): Promise<z.infer<typeof statementHistoryOut>> {
  if ("continuation" in history) {
    const selectionId = z.uuid().safeParse(history.continuation).data;
    const [row] = selectionId
      ? await repositoryQueries(db)
          .select({ cursor: statementHistorySelection.cursor })
          .from(statementHistorySelection)
          .where(eq(statementHistorySelection.selection, selectionId))
      : [];
    const request = historyCursor.safeParse(row?.cursor);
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
    if (after || counts.accepted) {
      const initialCursor = {
        ...request,
        after,
        totals: {
          accepted: counts.accepted,
          alreadyBooked: counts.alreadyBooked,
          skipped: counts.skipped,
        },
      };
      await repositoryQueries(tx).insert(statementHistorySelection).values({
        selection: request.selection,
        memberUserId: actor.userId,
        cursor: initialCursor,
        failureWorkPublished: false,
      });
      await scheduleStatementHistorySingleton(tx);
    }
    return { ...counts, continuation };
  };
  return history.preview
    ? repositoryTransactionDatabase(db, select, {
        isolationLevel: "repeatable read",
        accessMode: "read only",
      })
    : householdWrite(db, select);
}

export type OpenHistorySelection =
  | { kind: "ready"; cursor: Scan }
  | { kind: "waiting"; availableAt: Date | null }
  | { kind: "none" };

/** Select the oldest open StatementHistorySelection that is ready to advance. */
export async function selectNextOpenHistorySelection(
  db: Database,
): Promise<OpenHistorySelection> {
  const { rows } = await repositoryQueries(db).execute<{
    selection: string;
    cursor: unknown;
    waitingOnAsk: boolean;
  }>(sql`
    SELECT s.selection::text AS selection,
      s.cursor,
      (s.cursor->>'active' IS NOT NULL AND EXISTS (
        SELECT 1 FROM "AskScope" sc
        JOIN "Ask" a ON a.id = sc."askId"
        WHERE sc."scopeKind" = ${"pass"}
          AND sc."scopeKey" = ${CLASSIFY_HISTORY} || ':' || s.selection::text
          AND sc."cancelledAt" IS NULL
          AND a."cancelledAt" IS NULL
          AND a.state IN (${askState.enum.unknown}, ${askState.enum.sent})
          AND NOT EXISTS (
            SELECT 1 FROM "Answer" ans WHERE ans."inputHash" = a."inputHash"
          )
      )) AS "waitingOnAsk"
    FROM "StatementHistorySelection" s
    WHERE s."doneAt" IS NULL
    ORDER BY s."createdAt" ASC, s.selection ASC
    LIMIT 50
  `);
  if (!rows.length) return { kind: "none" };
  const now = Date.now();
  let earliestWait: Date | null = null;
  let hasAskWait = false;
  for (const row of rows) {
    const parsed = historyCursor.safeParse(row.cursor);
    if (!parsed.success) {
      log.warn("malformed_statement_history_cursor", {
        selection: row.selection,
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      });
      continue;
    }
    if (row.waitingOnAsk) {
      hasAskWait = true;
      continue;
    }
    if (parsed.data.evidenceWait && parsed.data.evidenceWaitUntil) {
      const waitUntil = new Date(parsed.data.evidenceWaitUntil);
      if (waitUntil.getTime() > now) {
        if (!earliestWait || waitUntil < earliestWait) {
          earliestWait = waitUntil;
        }
        continue;
      }
    }
    return { kind: "ready", cursor: parsed.data };
  }
  if (earliestWait) return { kind: "waiting", availableAt: earliestWait };
  if (hasAskWait) return { kind: "waiting", availableAt: null };
  return { kind: "none" };
}

/** Persist durable selection progress and optional completion timestamp. */
export async function updateStatementHistorySelection(
  tx: Database,
  selection: string,
  cursor: Scan,
  options: { done?: boolean } = {},
): Promise<void> {
  const failureWorkPublished = Boolean(cursor.failureWorkPublished);
  await repositoryQueries(tx).execute(sql`
    UPDATE "StatementHistorySelection"
    SET cursor = ${JSON.stringify(cursor)}::jsonb,
      "failureWorkPublished" = "failureWorkPublished" OR ${failureWorkPublished},
      "doneAt" = ${options.done ? sql`coalesce("doneAt", now())` : sql`"doneAt"`},
      "updatedAt" = now()
    WHERE selection = ${selection}::uuid
  `);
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
    JOIN "SourceTransactionRecord" o ON d.subject='bank:' || o.id AND o.id=o."eventId" AND o."retiredAt" IS NULL
    LEFT JOIN "RecordKey" k ON k."scopeKind"='bankEvent' AND k."scopeKey"=o.id::text AND k.entity=${"financialTransaction"}
    LEFT JOIN "ScopeState" s ON s."scopeKind"='purchaseEvent' AND s."scopeKey"=k."entityId"::text
    WHERE d.channel=${"assignment"} AND d.slot=${"accept"} AND d.value->>'selection'=${cursor.selection}
      AND NOT (${JSON.stringify(cursor.failed ?? {})}::jsonb ? o.id::text)
      AND d.value->>'observationId'=o."currentObservationId"::text AND o."withdrawnAt" IS NULL
      AND o."supersededByEventId" IS NULL AND o.disposition=${"open"}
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

/** A finished selection completes the Run its selection carries, if any. */
export async function finishStatementHistoryRun(
  db: Database,
  selection: string,
) {
  await repositoryQueries(db).execute(sql`
    UPDATE "Run" r SET status=${"completed"}, "failureCode"=NULL, "dispatchError"=NULL,
      "endedAt"=now(), "updatedAt"=now()
    FROM "StatementHistorySelection" s WHERE s.selection=${selection}::uuid AND r.id=s."runId"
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
    FROM "SourceTransactionRecord" o LEFT JOIN "RecordKey" k ON k."scopeKind"='bankEvent'
      AND k."scopeKey"=o.id::text AND k.entity=${"financialTransaction"}
    LEFT JOIN "ScopeState" s ON s."scopeKind"='purchaseEvent' AND s."scopeKey"=k."entityId"::text
    WHERE o.id=${occurrenceId}::uuid AND (o."acceptedTransactionId" IS NOT NULL OR k."entityId" IS NOT NULL)`);
  return result.rows[0];
}

/** Reads the current observation and accepted transaction pointers for a statement history occurrence. */
export async function readHistoryOccurrenceState(
  db: Database,
  occurrenceId: string,
) {
  const [owner] = await repositoryQueries(db)
    .select({
      id: sourceTransactionRecord.id,
      currentObservationId: sourceTransactionRecord.currentObservationId,
      acceptedTransactionId: sourceTransactionRecord.acceptedTransactionId,
    })
    .from(sourceTransactionRecord)
    .where(
      eq(
        sourceTransactionRecord.id,
        parseEntityId("sourceTransactionRecord", occurrenceId),
      ),
    )
    .limit(1);
  return owner ?? null;
}

/** Restore the open failures from the selection cursor without revisiting a bank record. */
export async function publishHistoryFailures(db: Database, cursor: Scan) {
  const q = repositoryQueries(db);
  // includes-merged-record-key -- failure restoration treats occurrences with a merged RecordKey as already booked
  const inserted = await q.execute<{ scopeKey: string }>(sql`
    WITH selections AS (
      SELECT ${cursor.selection}::text AS key, ${JSON.stringify(cursor)}::jsonb AS cursor, now() AS at
    ), owed AS (
      SELECT DISTINCT ON (o.id) o.id::text AS key, s.at,
        coalesce(s.cursor->'failed'->>o.id::text, s.cursor->>'stoppedError') AS reason
      FROM selections s
      JOIN "Decision" d ON d.value->>'selection' = s.key AND d.slot = ${"accept"} AND d.channel = ${"assignment"}
      JOIN "SourceTransactionRecord" o ON d.subject = 'bank:' || o.id
      WHERE o.id=o."eventId" AND o."retiredAt" IS NULL AND o."withdrawnAt" IS NULL AND o."supersededByEventId" IS NULL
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
      SELECT selection::text AS key, cursor FROM "StatementHistorySelection"
      WHERE NOT "failureWorkPublished"
        AND (cursor ? 'stoppedError' OR coalesce(cursor->'failed', '{}'::jsonb) <> '{}'::jsonb)
      ORDER BY selection LIMIT 1 FOR NO KEY UPDATE SKIP LOCKED
    `);
    const row = rows[0];
    if (!row) return;
    await publishHistoryFailures(tx, historyCursor.parse(row.cursor));
    await q.execute(sql`UPDATE "StatementHistorySelection"
      SET cursor = cursor || '{"failureWorkPublished":true}'::jsonb,
        "failureWorkPublished" = true,
        "updatedAt" = now()
      WHERE selection = ${row.key}::uuid`);
  });
}

/** Return an interrupted selection to the exact retained occurrence. Its
 * earlier forward cursor and unrelated failure receipts remain in force. */
export async function resumeInterruptedHistory(
  db: Database,
  options: { schedule?: boolean } = {},
) {
  const q = repositoryQueries(db);
  // includes-merged-record-key -- failure recovery skips occurrences with any booked or merged RecordKey
  const { rows } = await q.execute<{
    resumedCount: number;
    deletedKeys: string[];
  }>(sql`
    WITH interrupted AS (
      SELECT s.selection, candidate.id, candidate.error
      FROM "StatementHistorySelection" s CROSS JOIN LATERAL (
        SELECT f.key AS id, f.value AS error FROM jsonb_each_text(s.cursor->'failed') f
        JOIN "SourceTransactionRecord" o ON o.id = CASE WHEN pg_input_is_valid(f.key, ${"uuid"}) THEN f.key::uuid END AND o.id = o."eventId" AND o."retiredAt" IS NULL
        JOIN "Ask" a ON a."inputHash" = split_part(f.value, ' ', 5)
        JOIN "AskScope" sc ON sc."askId" = a.id AND sc."scopeKind" = ${"pass"}
          AND sc."scopeKey" = ${CLASSIFY_HISTORY} || ':' || s.selection::text
        JOIN LATERAL (SELECT d.kind, d.value FROM "Decision" d WHERE d.subject = 'bank:' || f.key
          AND d.channel = ${"assignment"} AND d.slot = ${"accept"} ORDER BY d.at DESC, d.id DESC LIMIT 1) accepted
          ON accepted.kind = ${"set"} AND accepted.value->>'selection' = s.selection::text
          AND accepted.value->>'observationId' = o."currentObservationId"::text
        WHERE f.value IN ('The ' || a.feature || ' call for ' || a."inputHash" || ' went out and its outcome is unknown.',
          'The ' || a.feature || ' call for ' || a."inputHash" || ' went out and its outcome is unknown; it is not sent again automatically.')
          AND o.disposition = ${"open"} AND o."withdrawnAt" IS NULL AND o."supersededByEventId" IS NULL
          AND o."replacementObservationId" IS NULL AND o."acceptedTransactionId" IS NULL
          AND NOT EXISTS (SELECT FROM "RecordKey" k WHERE k."scopeKind"='bankEvent' AND k."scopeKey"=f.key AND k.entity=${"financialTransaction"})
        ORDER BY f.key LIMIT 1
      ) candidate
      WHERE s.cursor ? ${"failed"} AND s.cursor->>'active' IS NULL
      FOR UPDATE OF s SKIP LOCKED
    ), resumed AS (
      UPDATE "StatementHistorySelection" s
      SET cursor = (CASE WHEN s.cursor->>'stoppedError' = 'Selection stopped after five consecutive row failures: ' || i.error
          THEN s.cursor - 'stoppedError' ELSE s.cursor END - 'evidenceWait' - 'evidenceWaitUntil')
          || jsonb_build_object('active', i.id, 'failed', (s.cursor->'failed') - i.id, 'consecutiveFailures', 0),
        "doneAt" = NULL,
        "updatedAt" = now()
      FROM interrupted i WHERE s.selection = i.selection
      RETURNING i.id
    ), deleted AS (
      DELETE FROM "ScopeState" st USING resumed
      WHERE st."scopeKind" = ${STATEMENT_HISTORY_FAILURE_SCOPE} AND st."scopeKey" = resumed.id
        AND st.rules = 'work-publication'
      RETURNING st."scopeKey"
    )
    SELECT (SELECT count(*)::int FROM resumed) AS "resumedCount",
      coalesce((SELECT jsonb_agg("scopeKey") FROM deleted), '[]'::jsonb) AS "deletedKeys"`);
  const summary = rows[0];
  if (summary?.deletedKeys.length)
    await syncWorkItemsForScopes(
      q,
      summary.deletedKeys.map((key) => ({
        kind: STATEMENT_HISTORY_FAILURE_SCOPE,
        key,
      })),
    );
  if ((summary?.resumedCount ?? 0) > 0 && options.schedule !== false) {
    await scheduleStatementHistorySingleton(db);
  }
}
