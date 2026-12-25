import { auditLogActionSchema } from "@cubby/schemas/audit";
import { entitySchema } from "@cubby/schemas/entity";
import {
  type LedgerPartyId,
  parseShortcodeFor,
  type UserId,
} from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party-fields";
import { activitySince, type ActivitySeen } from "@cubby/schemas/observability";
import { and, eq, sql } from "drizzle-orm";

import { reportRows } from "~/domains/observability/server/repo/query";
import type { Database } from "~/server/db/database";
import { getDatabaseFreshnessPort } from "~/server/db/freshness/client";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryAfterCommit,
  repositoryQueries,
} from "~/server/db/repository-access.boundary";
import { ledgerParty } from "~/server/db/retained-tables";
import { createAppError } from "~/server/errors/app-error";
import { automaticAuditRowSql } from "~/server/generic/audit-log/repo/audit-log";
import { getAuditLog } from "~/server/generic/audit-log/repo/audit-log-read";

export const pulseKey = (user: UserId) => "household-pulse:" + user;
export const seenKey = (user: UserId) => "activity-seen:" + user;
const memberFilter = (user: UserId) =>
  and(
    eq(ledgerParty.userId, user),
    eq(ledgerParty.kind, ledgerPartyKind.enum.member),
    notDeleted(ledgerParty),
  );
export async function activityMember(db: Database, user: UserId) {
  const [row] = await repositoryQueries(db)
    .select({
      id: ledgerParty.id,
      shortcode: ledgerParty.shortcode,
      seen: ledgerParty.activitySeenAt,
    })
    .from(ledgerParty)
    .where(memberFilter(user))
    .limit(1);
  return {
    id: row?.id ?? null,
    party: row
      ? {
          id: row.id,
          shortcode: parseShortcodeFor("ledgerParty", row.shortcode),
        }
      : null,
    since: row?.seen?.toISOString() ?? null,
  };
}
export async function markActivitySeen(
  db: Database,
  user: UserId,
): Promise<ActivitySeen> {
  const [row] = await repositoryQueries(db)
    .update(ledgerParty)
    .set({
      activitySeenAt: sql`greatest("activitySeenAt",date_trunc('milliseconds',clock_timestamp()))`,
    })
    .where(memberFilter(user))
    .returning({ seen: ledgerParty.activitySeenAt });
  if (!row?.seen)
    throw createAppError(
      "LEDGER_PARTY_NOT_FOUND",
      "This login has no linked household member.",
    );
  const activitySeenAt = row.seen.toISOString();
  await repositoryAfterCommit(db, async () => {
    const port = getDatabaseFreshnessPort();
    if (port) {
      await port.writeObservabilitySnapshot(
        seenKey(user),
        1,
        JSON.stringify(activitySeenAt),
        activitySeenAt,
      );
      await port.markObservabilitySnapshotDirty([pulseKey(user)]);
    }
  });
  return { activitySeenAt };
}

const verbs = [
  ["orders", "Filed orders", "shopping", "/purchases"],
  ["charges", "Matched card charges", "money", "/financial-transactions"],
  ["deliveries", "Linked deliveries", "shopping", "/shipments"],
  ["products", "Enriched products", "catalog", "/products"],
] as const;
export function outcomeItems(db: Database, start: string, since: string) {
  const from = sql`${start}::timestamp`;
  return reportRows(
    db,
    activitySince.shape.items.element,
    sql`WITH receipts(key,id,at) AS (
    SELECT ${verbs[0][0]}::text,p.id,p."createdAt" FROM "Purchase" p WHERE ${notDeleted("p")} AND p."createdAt">${from} AND p."runId" IS NOT NULL
    UNION ALL SELECT ${verbs[1][0]},a."transactionId",a."createdAt" FROM "FinancialTransactionAllocation" a
      JOIN "FinancialTransaction" t ON t.id=a."transactionId" AND ${notDeleted("t")} JOIN "Purchase" p ON p.id=a."purchaseId" AND ${notDeleted("p")}
      WHERE ${notDeleted("a")} AND a."createdAt">${from}
    UNION ALL SELECT ${verbs[2][0]},s.id,s."createdAt" FROM "Shipment" s WHERE ${notDeleted("s")} AND s."purchaseId" IS NOT NULL AND s."createdAt">${from}
    UNION ALL SELECT ${verbs[2][0]},a."entityId",a."createdAt" FROM "AuditLog" a WHERE a."createdAt">${from} AND a."entityKind"=${entitySchema.enum.shipment}
      AND a.changes->'purchaseId'->>'to' IS NOT NULL
    UNION ALL SELECT ${verbs[3][0]},a."entityId",a."createdAt" FROM "AuditLog" a WHERE a."createdAt">${from}
      AND a."entityKind"=${entitySchema.enum.product} AND a.action=${auditLogActionSchema.enum.update} AND ${automaticAuditRowSql("a")}
  ), words AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify(verbs.map(([key, label, domain, link]) => ({ key, label, domain, link })))}::jsonb) AS w(key text,label text,domain text,link text))
  SELECT w.key,w.label AS "verbLabel",w.domain,w.link,count(DISTINCT r.id)::int AS count,
    count(DISTINCT r.id) FILTER (WHERE r.at>${since}::timestamp)::int AS "sinceLastSeenCount"
    FROM receipts r JOIN words w USING(key) GROUP BY w.key,w.label,w.domain,w.link ORDER BY count DESC,w.key`,
  );
}

export async function readActivitySince(
  db: Database,
  user: UserId,
  since?: string,
) {
  const member = await activityMember(db, user);
  const sinceAt =
    since ?? member.since ?? new Date(Date.now() - 86_400_000).toISOString();
  const [items, audit] = await Promise.all([
    outcomeItems(db, sinceAt, sinceAt),
    readChanges(db, member.id, sinceAt),
  ]);
  return {
    sinceAt,
    items,
    entries: audit.entries.map((row) => ({
      entity: row.entityKind,
      shortcode: row.entityId,
      action: row.action,
      at: row.createdAt.toISOString(),
    })),
    moreEntries: Boolean(audit.nextCursor),
  };
}
function readChanges(
  db: Database,
  memberPartyId: LedgerPartyId | null,
  since: string,
) {
  return getAuditLog(db, { memberPartyId, createdAfter: since, limit: 50 });
}
