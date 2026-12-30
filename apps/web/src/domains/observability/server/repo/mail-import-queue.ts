import {
  emailStatus,
  mailboxClassification,
} from "@cubby/schemas/mailbox-research";
import { sourcesOverviewData } from "@cubby/schemas/observability";
import { runStatus } from "@cubby/schemas/run-fields";
import { and, eq, gte, sql } from "drizzle-orm";

import { readMailImportQueue } from "~/domains/purchase-import/server/repo/mail-import-run";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { email, ledgerParty, run } from "~/server/db/retained-tables";

const HOUR_MS = 60 * 60 * 1000;

export type PrecomputedMailQueueStates = {
  waitingClassification: number;
  researching: number;
  byMember: ReadonlyMap<
    string,
    { waitingClassification: number; researching: number }
  >;
};

export type MemberMailQueueCounts = {
  readyToImport: number;
  waitingClassification: number;
  researching: number;
  activeRuns: number;
};

/**
 * `/system/sources`' Mail import queue strip: what waits for first admission
 * (and how old it is), what waits upstream on classification, what Runs
 * research now, and the last hour's completed Mail import throughput, plus a
 * per-member breakdown keyed by LedgerParty shortcode.
 */
export async function readMailImportQueueStats(
  db: Database,
  now = new Date(),
  precomputedStates?: PrecomputedMailQueueStates,
) {
  const q = repositoryQueries(db);
  const queue = await readMailImportQueue(db);

  let waitingClassification: number;
  let researching: number;
  let stateByMember: ReadonlyMap<
    string,
    { waitingClassification: number; researching: number }
  >;
  if (precomputedStates) {
    waitingClassification = precomputedStates.waitingClassification;
    researching = precomputedStates.researching;
    stateByMember = precomputedStates.byMember;
  } else {
    const stateRows = await q
      .select({
        ledgerPartyId: ledgerParty.shortcode,
        waitingClassification: sql<number>`count(*) FILTER (WHERE ${email.status} = ${emailStatus.enum.pending} AND (${email.classification} IS NULL OR ${email.classification} = ${mailboxClassification.enum.uncertain}))::int`,
        researching: sql<number>`count(*) FILTER (WHERE ${email.status} = ${emailStatus.enum.researching})::int`,
      })
      .from(email)
      .innerJoin(ledgerParty, eq(ledgerParty.id, email.ledgerPartyId))
      .where(notDeleted(email))
      .groupBy(ledgerParty.shortcode);
    waitingClassification = 0;
    researching = 0;
    const map = new Map<
      string,
      { waitingClassification: number; researching: number }
    >();
    for (const row of stateRows) {
      waitingClassification += row.waitingClassification;
      researching += row.researching;
      map.set(row.ledgerPartyId, {
        waitingClassification: row.waitingClassification,
        researching: row.researching,
      });
    }
    stateByMember = map;
  }

  const [throughput] = await q
    .select({
      runs: sql<number>`count(*)::int`,
      emails: sql<number>`coalesce(sum(CASE WHEN jsonb_typeof(${run.input}->'sources') = 'array' THEN jsonb_array_length(${run.input}->'sources') ELSE 0 END), 0)::int`,
      medianSec: sql<
        number | null
      >`percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (${run.endedAt} - ${run.startedAt})))`,
    })
    .from(run)
    .where(
      and(
        notDeleted(run),
        eq(run.purpose, "mail_import"),
        eq(run.status, runStatus.enum.completed),
        gte(run.endedAt, new Date(now.getTime() - HOUR_MS)),
      ),
    );
  const runs = throughput?.runs ?? 0;
  const emails = throughput?.emails ?? 0;
  const median =
    throughput?.medianSec == null ? null : Number(throughput.medianSec);

  const byMember = new Map<string, MemberMailQueueCounts>();
  const memberCodes = new Set([
    ...queue.byMember.keys(),
    ...stateByMember.keys(),
  ]);
  for (const code of memberCodes) {
    const qCounts = queue.byMember.get(code);
    const sCounts = stateByMember.get(code);
    byMember.set(code, {
      readyToImport: qCounts?.readyToImport ?? 0,
      waitingClassification: sCounts?.waitingClassification ?? 0,
      researching: sCounts?.researching ?? 0,
      activeRuns: qCounts?.activeRuns ?? 0,
    });
  }

  return {
    mailImportQueue: sourcesOverviewData.shape.mailImportQueue.parse({
      readyToImport: queue.readyToImport,
      waitingClassification,
      researching,
      activeRuns: queue.activeRuns,
      maxActiveRuns: queue.maxActiveRuns,
      oldestReadyReceivedAt: queue.oldestReadyReceivedAt?.toISOString() ?? null,
      newestReadyReceivedAt: queue.newestReadyReceivedAt?.toISOString() ?? null,
      lastHourCompletedRuns: runs,
      lastHourCompletedEmails: emails,
      lastHourAvgEmailsPerRun:
        runs > 0 ? Math.round((emails / runs) * 10) / 10 : null,
      lastHourMedianDurationSec:
        runs > 0 && median !== null && Number.isFinite(median)
          ? Math.round(median)
          : null,
    }),
    byMember,
  };
}
