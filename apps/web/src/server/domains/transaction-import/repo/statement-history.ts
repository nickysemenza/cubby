import type { ActorContext } from "@cubby/schemas/context";
import {
  STATEMENT_HISTORY_PASS,
  statementHistorySelector,
  statementHistoryOut,
} from "@cubby/schemas/statement-decision";
import { parseShortcodeFor } from "@cubby/shared";
import { sql, type SQL } from "drizzle-orm";
import type { z } from "zod";

import type { Database } from "~/server/db";
import { sourceOccurrenceHasUnresolvedHistory } from "~/server/db/computed/source-occurrence-history-sql";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import { financialAccount, vendor } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { withinPostingDateWindow } from "~/server/domains/financial-transaction/policy/settlement-window";
import { matchStatementAccount } from "~/server/domains/financial-transaction/policy/statement-account";
import { reconcileBankTransaction } from "~/server/domains/financial-transaction/repo/reconcile-bank-transaction";
import { reconcilePurchaseOrder } from "~/server/domains/purchase-money/repo/reconcile-purchase-order";
import { statementProviderAccountId } from "~/server/domains/transaction-import/policy/source-transaction-record-identity";
import { createAppError } from "~/server/errors/app-error";

const PAGE_SIZE = 32;
export const CLASSIFY_HISTORY = STATEMENT_HISTORY_PASS;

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
  account: string | null;
  assigned: boolean;
  booked: boolean;
  reason: string | null;
};

type Selector = z.infer<typeof statementHistorySelector>;

/**
 * Direct transactional statement history acceptance (ADR 0036).
 * Replaces the retired `StatementHistorySelection` + `classify-history` kernel
 * pass with bounded direct reconciliation via `reconcileBankTransaction` and
 * `reconcilePurchaseOrder`.
 */
export async function acceptStatementHistory(
  db: Database,
  actor: ActorContext,
  history: Selector | { continuation: string },
): Promise<z.infer<typeof statementHistoryOut>> {
  if ("continuation" in history) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Statement history continuation tokens are retired; pass a date/account selector directly.",
    );
  }

  const runPage = async (tx: Database) => {
    const q = repositoryQueries(tx);
    const selectedDates = sql`true
      ${history.from ? sql`AND r."statementDate" >= ${history.from}::date` : sql``}
      ${history.to ? sql`AND r."statementDate" <= ${history.to}::date` : sql``}`;

    const readRows = (filter: SQL) =>
      q.execute<HistoryRow>(sql`
      SELECT o.id, o.shortcode, r.id AS head, r.source, r."accountDescriptor" AS descriptor,
        r."providerAccountId" AS provider, r."providerData" AS "providerData",
        r."statementDate" AS date, abs(r."providerAmountMinor")::text AS amount,
        (${selectedDates}) AS "inRange",
        CASE WHEN account.id IS NULL THEN o."accountId"::text ELSE account.value #>> '{}' END AS account,
        account.id IS NOT NULL AS assigned,
        (o."acceptedTransactionId" IS NOT NULL) AS booked,
        CASE WHEN o."withdrawnAt" IS NOT NULL THEN 'withdrawn'
          WHEN o."supersededByEventId" IS NOT NULL OR o."replacementObservationId" IS NOT NULL THEN ${"superseded"}
          WHEN o.disposition <> ${"open"} THEN o.disposition
          WHEN o."reviewState" <> ${"ready"} THEN o."reviewState"
          WHEN r.id IS NULL THEN 'no_current_observation'
          WHEN (SELECT d.kind FROM "Decision" d WHERE d.subject='bank:' || o.id AND d.channel=${"rejection"} ORDER BY d.at DESC,d.id DESC LIMIT 1)=${"reject"} THEN ${"rejected"}
          WHEN ${sourceOccurrenceHasUnresolvedHistory(sql`o.id`, sql`o."acceptedTransactionId"`)} THEN ${"ownership_conflict"}
          END AS reason
      FROM "SourceTransactionRecord" o
      LEFT JOIN "SourceTransactionRecord" r ON r.id=o."currentObservationId" AND r."eventId"=o.id AND ${notDeleted("r")}
      LEFT JOIN LATERAL (
        SELECT d.id, d.value, d.kind FROM "Decision" d
        WHERE d.subject IN ('bank:' || o.id, 'sourceTransactionRecord:' || o.id)
          AND d.channel=${"assignment"} AND d.slot='accountId'
        ORDER BY d.at DESC, d.id DESC LIMIT 1
      ) account ON account.kind <> ${"release"}
      WHERE o.id=o."eventId" AND o."retiredAt" IS NULL
      ${filter}`);

    const after = history.previewAfter ?? null;
    const rows = await readRows(
      sql`AND (${selectedDates}) ${after ? sql`AND o.shortcode > ${after}` : sql``}
      ORDER BY o.shortcode LIMIT ${PAGE_SIZE + 1}`,
    );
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

    const resolveAccount = (row: HistoryRow) => {
      let account = roster.find(
        (a) => a.id === row.account || a.shortcode === row.account,
      );
      if (!account && !row.assigned && row.head) {
        const match = matchStatementAccount(
          {
            source: row.source,
            descriptor: row.descriptor,
            providerAccountId: statementProviderAccountId(
              row.source,
              row.provider,
              row.providerData,
            ),
            date: row.date,
          },
          roster,
          { recoverDescriptor: true },
        );
        if (match.kind === "matched") account = match.account;
      }
      return account;
    };

    const skipped: Record<string, number> = {};
    let alreadyBooked = 0;
    const heads: {
      occurrenceId: string;
      observationId: string;
      accountId: string;
      code: string;
      date: string;
      source: string;
      amount: string;
    }[] = [];

    for (const row of page) {
      const account = resolveAccount(row);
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
      heads.push({
        occurrenceId: row.id,
        observationId: row.head,
        accountId: account.id,
        code: account.shortcode,
        date: row.date,
        source: row.source,
        amount: row.amount,
      });
    }

    const next =
      rows.rows.length > PAGE_SIZE
        ? parseShortcodeFor("sourceTransactionRecord", page.at(-1)!.shortcode)
        : null;

    if (history.preview) {
      const previewAccounts: NonNullable<
        z.infer<typeof statementHistoryOut>["preview"]
      >["accounts"] = Object.fromEntries(
        roster
          .filter(
            (a) =>
              !("accountId" in history) || a.shortcode === history.accountId,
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
      const nearby: { rows: HistoryRow[] } = heads.length
        ? await readRows(sql`AND EXISTS (
            SELECT 1 FROM ${previewHeads}
            WHERE r."providerAmountMinor" IN (h.amount, -h.amount)
              AND r."statementDate" BETWEEN h.date - 7 AND h.date + 7)`)
        : { rows: [] };
      const peers: { row: HistoryRow; accountId: string }[] = [];
      for (const row of nearby.rows) {
        if (!row.head || row.booked) continue;
        const account = resolveAccount(row);
        if (!account) continue;
        if (row.inRange && !row.reason)
          peers.push({ row, accountId: account.id });
      }
      for (const head of heads) {
        const counts = previewAccounts[head.code]!;
        const matches = peers.filter(
          ({ row, accountId }) =>
            row.id !== head.occurrenceId &&
            accountId === head.accountId &&
            row.amount === head.amount,
        );
        const near = matches.filter(({ row }) =>
          withinPostingDateWindow(head.date, row.date),
        );
        const beyond = matches.some(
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
        if (!near.length && !beyond) counts.newBookings++;
      }
      return {
        accepted: 0,
        alreadyBooked,
        skipped,
        continuation: null,
        preview: { accounts: previewAccounts, nextAfter: next },
      };
    }

    const actorKind =
      actor.channel === "system"
        ? ("system" as const)
        : actor.agentId
          ? ("agent" as const)
          : ("member" as const);
    const actorId = actor.agentId ?? actor.userId;

    if (heads.length) {
      await q.insert(decision).values(
        heads.map((head) => ({
          channel: "assignment" as const,
          kind: "set" as const,
          subject: `bank:${head.occurrenceId}`,
          slot: "accept",
          field: "accept",
          value: {
            observationId: head.observationId,
            accountId: head.accountId,
          },
          other: null,
          actorKind,
          actorId,
        })),
      );
    }

    let accepted = 0;
    for (const head of heads) {
      const bankOutcome = await reconcileBankTransaction(
        tx,
        head.observationId,
        { actor, skipDownstream: true },
      );
      if (
        bankOutcome.kind === "created" ||
        bankOutcome.kind === "updated" ||
        bankOutcome.kind === "attached"
      ) {
        accepted++;
        await reconcilePurchaseOrder(
          tx,
          { kind: "transaction", transactionId: bankOutcome.transactionId },
          { actor },
        );
      }
    }

    return {
      accepted,
      alreadyBooked,
      skipped,
      continuation: null,
    };
  };

  return history.preview
    ? repositoryTransactionDatabase(db, runPage, {
        isolationLevel: "repeatable read",
        accessMode: "read only",
      })
    : withMoneyLock(db, runPage);
}
