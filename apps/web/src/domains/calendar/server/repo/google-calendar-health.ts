import type {
  EntityReportOut,
  OperatorHealth,
  ReportRecordRow,
} from "@cubby/schemas/entity-report";
import { and, desc, eq, inArray, sql } from "drizzle-orm";

import { hasGoogleCalendarReadonlyScope } from "~/lib/google-auth";
import type { Database } from "~/server/db";
import { account } from "~/server/db/auth.schema";
import {
  googleCalendarSource,
  googleCalendarSync,
  googleCalendarSyncReceipt,
} from "~/server/db/google-calendar-schema";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ledgerParty } from "~/server/db/schema";

import { googleCalendarErrorMessage } from "./google-calendar-client";

/** An enabled calendar quiet this long has missed several daytime passes. */
const STALE_AFTER_MS = 12 * 60 * 60_000;
const RECEIPT_LIMIT = 10;

const HEALTH_RANK: Record<OperatorHealth, number> = {
  ok: 0,
  warning: 1,
  stalled: 2,
  error: 3,
};
const worst = (values: readonly OperatorHealth[]): OperatorHealth =>
  values.reduce<OperatorHealth>(
    (a, b) => (HEALTH_RANK[b] > HEALTH_RANK[a] ? b : a),
    "ok",
  );

/**
 * A member's Google Calendar connection and sync health for the
 * `ledgerParty.operator` inspector: Calendar access per Google account, each
 * enabled calendar's last sync, and recent sync receipts. Empty for a member
 * with no Google account.
 */
export async function googleCalendarOperatorReport(
  db: Database,
  memberCode: string,
  now: Date = new Date(),
): Promise<EntityReportOut> {
  const q = getDb(db);
  const [member] = await q
    .select({ userId: ledgerParty.userId })
    .from(ledgerParty)
    .where(and(eq(ledgerParty.shortcode, memberCode), notDeleted(ledgerParty)))
    .limit(1);
  if (!member?.userId) return { blocks: [] };
  const accounts = await q
    .select({ id: account.id, scope: account.scope })
    .from(account)
    .where(
      and(
        eq(account.providerId, "google"),
        sql`${account.userId} = ${member.userId}`,
      ),
    );
  if (!accounts.length) return { blocks: [] };
  const accountIds = accounts.map((row) => row.id);
  const [sources, receipts] = await Promise.all([
    q
      .select({ source: googleCalendarSource, sync: googleCalendarSync })
      .from(googleCalendarSource)
      .leftJoin(
        googleCalendarSync,
        eq(googleCalendarSync.sourceId, googleCalendarSource.id),
      )
      .where(
        and(
          inArray(googleCalendarSource.accountId, accountIds),
          eq(googleCalendarSource.enabled, true),
        ),
      )
      .orderBy(googleCalendarSource.name),
    q
      .select({
        sourceName: googleCalendarSource.name,
        trigger: googleCalendarSyncReceipt.trigger,
        status: googleCalendarSyncReceipt.status,
        eventsUpserted: googleCalendarSyncReceipt.eventsUpserted,
        eventsDeleted: googleCalendarSyncReceipt.eventsDeleted,
        durationMs: googleCalendarSyncReceipt.durationMs,
        errorCode: googleCalendarSyncReceipt.errorCode,
        createdAt: googleCalendarSyncReceipt.createdAt,
      })
      .from(googleCalendarSyncReceipt)
      .leftJoin(
        googleCalendarSource,
        eq(googleCalendarSource.id, googleCalendarSyncReceipt.sourceId),
      )
      .where(inArray(googleCalendarSyncReceipt.accountId, accountIds))
      .orderBy(desc(googleCalendarSyncReceipt.createdAt))
      .limit(RECEIPT_LIMIT),
  ]);

  const healths: OperatorHealth[] = [];
  const accessRows = accounts.map((row): ReportRecordRow => {
    const granted = hasGoogleCalendarReadonlyScope(
      (row.scope ?? "").split(/[,\s]+/).filter(Boolean),
    );
    if (!granted && sources.some(({ source }) => source.accountId === row.id))
      healths.push("warning");
    return {
      entity: null,
      id: null,
      title: "Google Calendar access",
      trailing: null,
      state: granted
        ? { kind: "done", label: "Granted" }
        : { kind: "skipped", label: "Not granted" },
      lines: granted
        ? []
        : [
            {
              text: "Reconnect Google to grant Calendar access.",
              tone: "muted",
            },
          ],
    };
  });
  const sourceRows = sources.map(({ source, sync }): ReportRecordRow => {
    const failing = sync?.lastErrorCode ?? null;
    const stale =
      !sync?.lastSuccessAt ||
      now.getTime() - sync.lastSuccessAt.getTime() > STALE_AFTER_MS;
    const health: OperatorHealth = source.unavailableAt
      ? "warning"
      : failing === "auth_required"
        ? "warning"
        : failing
          ? (sync?.failureCount ?? 0) >= 3
            ? "error"
            : "warning"
          : stale
            ? "warning"
            : "ok";
    healths.push(health);
    return {
      entity: null,
      id: null,
      title: source.name,
      trailing: null,
      ...(sync?.lastSuccessAt ? { at: sync.lastSuccessAt.toISOString() } : {}),
      state:
        health === "ok"
          ? { kind: "done", label: "Synced" }
          : source.unavailableAt
            ? { kind: "skipped", label: "Unavailable" }
            : failing
              ? { kind: "failed", label: failing.replaceAll("_", " ") }
              : {
                  kind: "warning",
                  label: sync?.lastSuccessAt ? "Stale" : "Never synced",
                },
      lines: [
        ...(source.isCubbySubscription
          ? [
              {
                text: "Cubby's own feed: its events are skipped.",
                tone: "muted" as const,
              },
            ]
          : []),
        // Fixed text per code: stored error text is never shown.
        ...(failing
          ? [
              {
                text: googleCalendarErrorMessage(failing),
                tone: "destructive" as const,
              },
            ]
          : []),
      ],
    };
  });
  const receiptRows = receipts.map((receipt): ReportRecordRow => ({
    entity: null,
    id: null,
    title: receipt.sourceName ?? "Removed calendar",
    trailing: `+${receipt.eventsUpserted} −${receipt.eventsDeleted}`,
    at: receipt.createdAt.toISOString(),
    state: {
      kind: receipt.status === "ok" ? "done" : "failed",
      label: receipt.status.replaceAll("_", " "),
    },
    lines: [
      {
        text: `${receipt.trigger} sync · ${receipt.durationMs} ms`,
        tone: "muted",
      },
      ...(receipt.errorCode
        ? [
            {
              text: googleCalendarErrorMessage(receipt.errorCode),
              tone: "destructive" as const,
            },
          ]
        : []),
    ],
  }));
  const health = worst(healths);
  return {
    blocks: [
      {
        kind: "records",
        key: "operator:google-calendar",
        title: "Google Calendar",
        empty: "No Google calendars are enabled.",
        rows: [...accessRows, ...sourceRows],
      },
      {
        kind: "records",
        key: "operator:google-calendar-receipts",
        title: "Google Calendar syncs",
        disclosureLabel: "Recent syncs",
        empty: "No Google Calendar sync has run yet.",
        rows: receiptRows,
      },
    ],
    operator: {
      health,
      summary:
        health === "ok"
          ? sources.length
            ? `${sources.length} Google calendar${sources.length === 1 ? "" : "s"} syncing.`
            : "No Google calendars enabled."
          : "A Google calendar needs attention.",
      sentryUrl: null,
      cloudflareUrl: null,
      durationMs: null,
      runId: null,
    },
  };
}
