import { entitySchema } from "@cubby/schemas/entity";
import { type LedgerPartyId, runShortcode } from "@cubby/schemas/identifiers";
import {
  RUN_PURPOSE_LABEL,
  runPurpose,
  runStatus,
  runStatusLabel,
} from "@cubby/schemas/run-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";
import {
  summarizeWorkReceipts,
  workReceiptsInput,
  type WorkReceiptCostKind,
  type WorkReceiptHelpedRecord,
  type WorkReceiptItem,
  type WorkReceiptsInput,
  type WorkReceiptsOutput,
} from "@cubby/schemas/work-receipts";
import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";

import { failedWithoutUsageSql } from "~/server/ai/repo/ai-usage-aggregation";
import type { Database } from "~/server/db";
import { vendorAccountLabelSql } from "~/server/db/computed/vendor-account-label";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  aiUsage,
  run as runTable,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { memberVisibleEntitySql } from "~/server/entity-kernel/repo/member-visible-entity";
import { shortcodeLabels } from "~/server/generic/shortcode/repo/shortcode-labels";

const DEFAULT_RECEIPTS_LIMIT = 50;
const failedWithoutUsage = failedWithoutUsageSql(aiUsage);

const touchedRowSchema = z.object({
  runId: z.string(),
  entity: entitySchema,
  id: z.string().min(1),
});

function classifyReceiptCost({
  aiCalls,
  chargedCost,
  chargedUnpricedCount,
  billingReasons,
}: {
  aiCalls: number;
  chargedCost: number;
  chargedUnpricedCount: number;
  billingReasons: readonly string[];
}): {
  costKind: WorkReceiptCostKind;
  knownCost: number;
  hasPlanCalls: boolean;
  hasUnpricedCalls: boolean;
} {
  const hasPlanCalls = billingReasons.includes("plan");
  const hasUnpricedCalls = chargedUnpricedCount > 0;
  if (aiCalls === 0) {
    return {
      costKind: "none",
      knownCost: 0,
      hasPlanCalls: false,
      hasUnpricedCalls: false,
    };
  }
  if (chargedCost > 0) {
    return {
      costKind: "known",
      knownCost: chargedCost,
      hasPlanCalls,
      hasUnpricedCalls,
    };
  }
  if (hasUnpricedCalls) {
    return {
      costKind: "not_reported",
      knownCost: 0,
      hasPlanCalls,
      hasUnpricedCalls,
    };
  }
  if (hasPlanCalls) {
    return {
      costKind: "plan",
      knownCost: 0,
      hasPlanCalls: true,
      hasUnpricedCalls: false,
    };
  }
  return {
    costKind: "known",
    knownCost: 0,
    hasPlanCalls: false,
    hasUnpricedCalls: false,
  };
}

function receiptTitle({
  purpose,
  vendorName,
  vendorAccountLabel,
}: {
  purpose: z.output<typeof runPurpose>;
  vendorName: string | null;
  vendorAccountLabel: string | null;
}): string {
  const base = RUN_PURPOSE_LABEL[purpose];
  const scope = vendorName ?? vendorAccountLabel;
  return scope ? `${base} · ${scope}` : base;
}

function receiptSummary({
  status,
  imported,
  updated,
  skipped,
  ordersSeen,
  failureCode,
  helpedCount,
}: {
  status: z.output<typeof runStatus>;
  imported: number;
  updated: number;
  skipped: number;
  ordersSeen: number;
  failureCode: string | null;
  helpedCount: number;
}): string {
  const changes = [
    imported > 0 ? `${imported} imported` : null,
    updated > 0 ? `${updated} updated` : null,
    skipped > 0 ? `${skipped} skipped` : null,
  ].filter((part): part is string => part !== null);
  const parts = [
    runStatusLabel(status),
    changes.length > 0
      ? changes.join(", ")
      : ordersSeen > 0
        ? countLabel(ordersSeen, "order") + " seen"
        : helpedCount > 0
          ? `Helped ${countLabel(helpedCount, "record")}`
          : null,
    failureCode ? `Code ${failureCode}` : null,
  ].filter((part): part is string => part !== null);
  return parts.join(" · ");
}

async function loadVisibleHelpedRecords(
  db: Database,
  memberPartyId: LedgerPartyId,
  runIds: readonly string[],
): Promise<Map<string, WorkReceiptHelpedRecord[]>> {
  const byRun = new Map<string, WorkReceiptHelpedRecord[]>();
  if (runIds.length === 0) return byRun;
  const rows = await getDb(db).execute(
    sql`WITH touched AS (
      SELECT ro."runId", ro."targetEntityId" AS "entityId"
      FROM "RunOperation" ro
      WHERE ro."runId" = ANY(${uuidArrayParam(runIds)})
        AND ro.kind = ${"target_outcome"}
        AND ro.state = ${"completed"}
        AND ro."targetEntityId" IS NOT NULL
      UNION
      SELECT al."runId", al."entityId"
      FROM "AuditLog" al
      WHERE al."runId" = ANY(${uuidArrayParam(runIds)})
        AND al."entityId" IS NOT NULL
    )
    SELECT DISTINCT t."runId"::text AS "runId", e.kind AS entity, e.shortcode AS id
    FROM touched t
    JOIN "Entity" e ON e.id = t."entityId"
    WHERE ${notDeleted("e")}
      AND e.kind <> ${sqlEnumConstant(entitySchema, "run")}
      AND ${memberVisibleEntitySql(memberPartyId)}
    ORDER BY t."runId"::text, e.kind, e.shortcode`,
    "objects",
  );
  const parsed = z.array(touchedRowSchema).parse(rows);
  if (parsed.length === 0) return byRun;
  const labels = await shortcodeLabels(db, [
    ...new Set(parsed.map((row) => row.id)),
  ]);
  for (const row of parsed) {
    const list = byRun.get(row.runId) ?? [];
    list.push({
      entity: row.entity,
      id: row.id,
      name: labels.get(row.id) ?? row.id,
    });
    byRun.set(row.runId, list);
  }
  return byRun;
}

/**
 * Recent Run receipts visible to the calling member, with AI call/retry counts,
 * duration, cost classification, and member-visible helped records.
 * Each shared receipt counts ONCE in the household known-cost total.
 */
export async function readMemberWorkReceipts(
  db: Database,
  memberPartyId: LedgerPartyId,
  rawInput: WorkReceiptsInput = {},
  now: Date = new Date(),
): Promise<WorkReceiptsOutput> {
  const input = workReceiptsInput.parse(rawInput);
  const limit = input.limit ?? DEFAULT_RECEIPTS_LIMIT;
  const client = getDb(db);

  const recentRuns = client.$with("recent_work_runs").as(
    client
      .select({
        id: runTable.id,
        shortcode: runTable.shortcode,
        vendorAccountId: runTable.vendorAccountId,
        purpose: runTable.purpose,
        status: runTable.status,
        startedAt: runTable.startedAt,
        endedAt: runTable.endedAt,
        ordersSeen: runTable.ordersSeen,
        imported: runTable.imported,
        updated: runTable.updated,
        skipped: runTable.skipped,
        failureCode: runTable.failureCode,
      })
      .from(runTable)
      .where(
        and(
          notDeleted(runTable),
          or(
            isNull(runTable.ledgerPartyId),
            eq(runTable.ledgerPartyId, memberPartyId),
          ),
        ),
      )
      .orderBy(desc(runTable.startedAt), desc(runTable.id))
      .limit(limit),
  );

  const runRows = await client
    .with(recentRuns)
    .select({
      id: recentRuns.id,
      shortcode: recentRuns.shortcode,
      vendorAccountLabel: sql<string | null>`${vendorAccountLabelSql}`,
      vendorName: vendor.name,
      purpose: recentRuns.purpose,
      status: recentRuns.status,
      startedAt: recentRuns.startedAt,
      endedAt: recentRuns.endedAt,
      ordersSeen: recentRuns.ordersSeen,
      imported: recentRuns.imported,
      updated: recentRuns.updated,
      skipped: recentRuns.skipped,
      failureCode: recentRuns.failureCode,
      aiCalls: sql<number>`count(${aiUsage.id})::int`,
      retries: sql<number>`(count(${aiUsage.id}) filter (where ${aiUsage.attempt} > 1))::int`,
      chargedCost: sql<number>`coalesce(sum(${aiUsage.chargedCost}), 0)::float8`,
      chargedUnpricedCount: sql<number>`(count(${aiUsage.id}) filter (where ${aiUsage.chargedCost} is null and not ${failedWithoutUsage}))::int`,
      billingReasons: sql<
        string[]
      >`coalesce(jsonb_agg(distinct ${aiUsage.costEvidence}->>'billingReason') filter (where ${aiUsage.costEvidence}->>'billingReason' is not null), '[]'::jsonb)`,
    })
    .from(recentRuns)
    .leftJoin(
      vendorAccount,
      and(
        eq(vendorAccount.id, recentRuns.vendorAccountId),
        notDeleted(vendorAccount),
      ),
    )
    .leftJoin(
      vendor,
      and(eq(vendor.id, vendorAccount.vendorId), notDeleted(vendor)),
    )
    .leftJoin(aiUsage, eq(aiUsage.runId, recentRuns.id))
    .groupBy(
      recentRuns.id,
      recentRuns.shortcode,
      recentRuns.vendorAccountId,
      recentRuns.purpose,
      recentRuns.status,
      recentRuns.startedAt,
      recentRuns.endedAt,
      recentRuns.ordersSeen,
      recentRuns.imported,
      recentRuns.updated,
      recentRuns.skipped,
      recentRuns.failureCode,
      vendorAccount.id,
      vendor.name,
    )
    .orderBy(desc(recentRuns.startedAt), desc(recentRuns.id));

  const helpedByRun = await loadVisibleHelpedRecords(
    db,
    memberPartyId,
    runRows.map((row) => row.id),
  );

  const items: WorkReceiptItem[] = runRows.map((row) => {
    const purpose = runPurpose.parse(row.purpose);
    const status = runStatus.parse(row.status);
    const helped = helpedByRun.get(row.id) ?? [];
    const billingReasons = Array.isArray(row.billingReasons)
      ? row.billingReasons
      : [];
    const cost = classifyReceiptCost({
      aiCalls: Number(row.aiCalls),
      chargedCost: Number(row.chargedCost),
      chargedUnpricedCount: Number(row.chargedUnpricedCount),
      billingReasons,
    });
    const durationMs = row.endedAt
      ? Math.max(0, row.endedAt.getTime() - row.startedAt.getTime())
      : null;
    return {
      runId: runShortcode.parse(row.shortcode),
      title: receiptTitle({
        purpose,
        vendorName: row.vendorName,
        vendorAccountLabel: row.vendorAccountLabel,
      }),
      purpose,
      status,
      startedAt: row.startedAt.toISOString(),
      endedAt: row.endedAt?.toISOString() ?? null,
      durationMs,
      aiCalls: Number(row.aiCalls),
      retries: Number(row.retries),
      ...cost,
      whatHappened: receiptSummary({
        status,
        imported: row.imported,
        updated: row.updated,
        skipped: row.skipped,
        ordersSeen: row.ordersSeen,
        failureCode: row.failureCode,
        helpedCount: helped.length,
      }),
      helped,
    };
  });

  return {
    observedAt: now.toISOString(),
    summary: summarizeWorkReceipts(items),
    items,
  };
}
