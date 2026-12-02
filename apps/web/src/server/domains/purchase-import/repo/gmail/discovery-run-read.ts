import type { LedgerPartyId, UserId } from "@cubby/schemas/identifiers";
import { runShortcode } from "@cubby/schemas/identifiers";
import {
  mailboxDiscoveryInput,
  mailboxDiscoveryProgressSummary,
  mailboxCoverageSummary,
  mailboxQueryListSummary,
} from "@cubby/schemas/mailbox-research";
import { runStatus, mailDiscoveryRunProgress } from "@cubby/schemas/run-fields";
import { and, eq, sql } from "drizzle-orm";

import { summarizeAiUsageForRun } from "~/server/ai/repo/ai-usage";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { aiUsage, mailboxCursor, run } from "~/server/db/schema";
import { readDiscoveryEmailAudit } from "~/server/domains/email/repo/discovery-email-audit";

type DiscoveryOwner = { userId: UserId; ledgerPartyId: LedgerPartyId };

/** A Workflow's persisted read needs its member owner, never an agent session. */
export async function findOwnedMailDiscovery(
  db: Database,
  publicId: string,
  owner: DiscoveryOwner | null,
) {
  const database = getDb(db);
  const [row] = await database
    .select({
      id: run.id,
      purpose: run.purpose,
      actorUserId: run.actorUserId,
      ledgerPartyId: run.ledgerPartyId,
    })
    .from(run)
    .where(
      and(eq(run.shortcode, runShortcode.parse(publicId)), notDeleted(run)),
    )
    .limit(1);
  if (row?.purpose !== "mail_discovery") return null;
  if (
    !owner ||
    row.actorUserId !== owner.userId ||
    row.ledgerPartyId !== owner.ledgerPartyId
  )
    throw new Error("Discovery Run does not belong to this member");
  return row;
}

export async function loadMailDiscoveryRead(
  db: Database,
  row: Pick<
    typeof run.$inferSelect,
    | "id"
    | "ledgerPartyId"
    | "actorUserId"
    | "status"
    | "failureCode"
    | "dispatchError"
  >,
  owner: DiscoveryOwner | null,
  page: { cursor?: string; limit: number } = { limit: 10 },
) {
  if (
    !owner ||
    row.actorUserId !== owner.userId ||
    row.ledgerPartyId !== owner.ledgerPartyId
  )
    throw new Error("Discovery Run does not belong to this member");
  const database = getDb(db);
  const [discovery] = await database
    .select({
      mailboxId: sql<string>`${run.input}->>'mailboxId'`,
      executionPolicy: sql<unknown>`${run.input}->>'executionPolicy'`,
      complete: sql<boolean>`${run.input}->>'emailAuditVersion' = '1' AND ${run.status}=${runStatus.enum.completed}::text`,
      queries: sql<unknown>`CASE WHEN jsonb_typeof(${run.input}->'scopedQueries')='array' THEN
      jsonb_build_object('total',jsonb_array_length(${run.input}->'scopedQueries'), 'sample',
        '[]'::jsonb) END`,
      checkpoint: sql<unknown>`CASE WHEN ${run.progress} IS NOT NULL THEN
      (${run.progress} - ${mailDiscoveryRunProgress.keyof().enum.page}::text) || jsonb_build_object(${mailDiscoveryRunProgress.keyof().enum.page}::text, CASE WHEN ${run.progress}->${mailDiscoveryRunProgress.keyof().enum.page}::text IS NOT NULL THEN
        jsonb_build_object('messageCount', coalesce(jsonb_array_length(${run.progress}#>'{page,messageIds}'),0),
          'eventCount', coalesce(jsonb_array_length(${run.progress}#>'{page,events}'),0)) END) END`,
      historyId: mailboxCursor.historyId,
      coverage: sql<unknown>`CASE WHEN ${mailboxCursor.coverage} IS NOT NULL THEN
      (${mailboxCursor.coverage} - 'scoped') || jsonb_build_object('scoped', (SELECT jsonb_build_object(
        'total', count(*), ${runStatus.enum.completed}::text, count(*) FILTER (WHERE completed), 'pending', count(*) FILTER (WHERE NOT completed),
        'nextPending', coalesce(jsonb_agg(value ORDER BY ord) FILTER (WHERE NOT completed AND pos<=10),'[]'::jsonb))
        FROM (SELECT *, row_number() OVER (PARTITION BY completed ORDER BY ord) pos
          FROM (SELECT value, ord, (value->>${runStatus.enum.completed}::text)::boolean AS completed FROM jsonb_array_elements(${mailboxCursor.coverage}->'scoped') WITH ORDINALITY q(value,ord)) roster) pending)) END`,
    })
    .from(run)
    .leftJoin(
      mailboxCursor,
      and(
        eq(mailboxCursor.ledgerPartyId, owner.ledgerPartyId),
        eq(mailboxCursor.provider, "gmail"),
        sql`${mailboxCursor.mailboxId} = ${run.input}->>'mailboxId'`,
      ),
    )
    .where(eq(run.id, row.id));
  if (!discovery) throw new Error("Discovery Run was not found");
  const totals = await summarizeAiUsageForRun(db, row.id);
  const [counts] = await database
    .select({
      callCount: sql<number>`count(*)::int`,
      retryCount: sql<number>`(count(*) filter (where ${aiUsage.attempt} > 1))::int`,
    })
    .from(aiUsage)
    .where(eq(aiUsage.runId, row.id));
  return {
    emails: await readDiscoveryEmailAudit(
      db,
      row,
      discovery.mailboxId,
      discovery.complete,
      page,
    ),
    scope: {
      mailboxId: discovery.mailboxId,
      scopedQueries: mailboxQueryListSummary
        .nullable()
        .parse(discovery.queries),
      executionPolicy: mailboxDiscoveryInput.shape.executionPolicy
        .unwrap()
        .nullable()
        .parse(discovery.executionPolicy),
    },
    checkpoint: mailboxDiscoveryProgressSummary
      .nullable()
      .parse(discovery.checkpoint),
    mailbox: {
      historyId: discovery.historyId,
      coverage: mailboxCoverageSummary.nullable().parse(discovery.coverage),
    },
    failureCode: row.failureCode,
    error: row.dispatchError,
    usage: {
      callCount: counts?.callCount ?? 0,
      retryCount: counts?.retryCount ?? 0,
      standardCost: totals.standardCost,
      chargedCost: totals.chargedCost,
      standardUnpricedCount: totals.standardUnpricedCount,
      chargedUnpricedCount: totals.chargedUnpricedCount,
      savings: totals.savings,
      comparedCalls: totals.comparedCalls,
      count: totals.count,
      failedWithoutUsageCount: totals.failedWithoutUsageCount,
      billingReasons: totals.billingReasons,
    },
  };
}
