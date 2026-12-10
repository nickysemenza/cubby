import {
  emailStatus,
  mailboxClassification,
} from "@cubby/schemas/mailbox-research";
import { sourcesOverviewData } from "@cubby/schemas/observability";
import { runStatus } from "@cubby/schemas/run-fields";
import { and, eq, gte, sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { email, run } from "~/server/db/retained-tables";
import { readMailImportQueue } from "~/server/domains/purchase-import/repo/mail-import-run";

const HOUR_MS = 60 * 60 * 1000;

/**
 * `/system/sources`' Mail import queue strip: what waits for first admission
 * (and how old it is), what waits upstream on classification, what Runs
 * research now, and the last hour's completed Mail import throughput.
 */
export async function readMailImportQueueStats(db: Database, now = new Date()) {
  const q = repositoryQueries(db);
  const queue = await readMailImportQueue(db);
  const [states] = await q
    .select({
      waitingClassification: sql<number>`count(*) FILTER (WHERE ${email.status} = ${emailStatus.enum.pending} AND (${email.classification} IS NULL OR ${email.classification} = ${mailboxClassification.enum.uncertain}))::int`,
      researching: sql<number>`count(*) FILTER (WHERE ${email.status} = ${emailStatus.enum.researching})::int`,
    })
    .from(email)
    .where(notDeleted(email));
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
  return sourcesOverviewData.shape.mailImportQueue.parse({
    readyToImport: queue.readyToImport,
    waitingClassification: states?.waitingClassification ?? 0,
    researching: states?.researching ?? 0,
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
  });
}
