import type {
  ActiveWorkRun,
  BackgroundRecentEvent,
  CoordinatorSlotHolder,
  RunsByHourBucket,
  StuckWorkItem,
} from "@cubby/schemas/background-overview";
import type { ActorContext } from "@cubby/schemas/context";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { emailLinkState } from "@cubby/schemas/email-fields";
import {
  financialTransactionKind,
  financialTransactionStatus,
} from "@cubby/schemas/financial-transaction-fields";
import {
  parseShortcodeFor,
  type LedgerPartyId,
} from "@cubby/schemas/identifiers";
import {
  AGENT_AUTHORIZATION_REQUIRED,
  AGENT_AUTHORIZATION_WAIT,
} from "@cubby/schemas/import-run-agent";
import {
  mailboxClassification,
  mailboxCoverage,
} from "@cubby/schemas/mailbox-research";
import {
  qualityOverviewData,
  sourcesOverviewData,
  type HouseholdPulse,
  type QualityOverview,
  type SourcesOverview,
} from "@cubby/schemas/observability";
import {
  captureStopCode,
  captureStopExplanation,
} from "@cubby/schemas/product-capture-research";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import {
  HOUSEHOLD_TIMEZONE,
  QUIET_HOURS_END,
  QUIET_HOURS_START,
} from "@cubby/schemas/values/client-constants";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import {
  countOpenNeedsYouQuestions,
  openNeedsYouInScope,
} from "~/domains/needs-you/server/repo/needs-you";
import {
  listGmailSyncTargets,
  listMemberMailboxes,
  listUnallocatedChargeSummaries,
} from "~/domains/purchase-import/server/repo/gmail/targets";
import { readMailImportSettings } from "~/domains/purchase-import/server/repo/mail-import-settings";
import { countUnattendedEnabledMembers } from "~/domains/retailer-capture/server/repo/itemization-switch";
import { failureCodeTitle } from "~/domains/run/run-failure-label";
import { workflowRunControlledBy } from "~/domains/run/server/repo/control-scope";
import { runStalledSql } from "~/domains/run/server/repo/run-rollup";
import { workRunVisibleTo } from "~/domains/run/server/repo/work-owners";
import { sanitizeRunErrorText } from "~/domains/run/server/run-phrases";
import {
  activeShipmentPredicateSql,
  shipmentObservationEtaDaySql,
  shipmentObservationOrderSql,
  shipmentObservationRowsSql,
} from "~/domains/shipment/server/repo/delivery-state";
import { readMemberShopBackfillStatus } from "~/domains/shop/server/repo/sync-health";
import { stuckRunWhere } from "~/domains/work/server/repo/kernel-diagnostics";
import {
  loadScheduledJobRuns,
  scheduledJobRunsSnapshotSchema,
} from "~/domains/work/server/repo/scheduled-jobs";
import { createConcurrencyLimiter } from "~/lib/concurrency-limiter";
import { householdHour, householdLocalDate } from "~/lib/household-date";
import { browserCompanionGrant } from "~/server/db/browser-companion-schema";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { isoTimestampSql, uuidArrayParam } from "~/server/db/helpers/query";
import { senderAddressSql } from "~/server/db/helpers/sender-address";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  ledgerParty,
  mailboxCursor,
  needsYouQuestion,
} from "~/server/db/retained-tables";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { waitingQualitySql } from "~/server/generic/data-quality/repo/exception-reasons";
import { isDirectMember } from "~/server/lib/member-actor";
import { COORDINATOR_SLOT_POOL } from "~/server/machinery/cron-gate/client";
import type { CronGateStatus } from "~/server/machinery/cron-gate/rpc";
import { createLogger } from "~/server/observability/log";

import {
  describeOverviewRun,
  OVERVIEW_RUN_PHRASE_COLUMNS_SQL,
  OVERVIEW_RUN_PHRASE_JOINS_SQL,
  PRODUCT_COMPLETE_SQL,
  safeAccountCode,
  safePartyCode,
  safeRunCode,
  safeVendorCode,
  sumMailSearchProgress,
  type OverviewRunPhraseRow,
} from "./overview-shared";

const log = createLogger("background-overview");

export const DEFAULT_ACCOUNT_LIMIT = 10;
const ACTIVE_RUN_LIMIT = 30;
const RECENT_RUN_LIMIT = 20;
const RECENT_FAILED_CHROME_LIMIT = 15;
const STUCK_ITEM_LIMIT = 25;
const RECENT_WINDOW_DAYS = 14;
const HOUR_MS = 60 * 60 * 1000;
const checkState = entityQualityCheckState.enum;
const UNLINKED_EMAIL_STATES = [
  emailLinkState.enum.none,
  emailLinkState.enum.suggested,
  emailLinkState.enum.dismissed,
  emailLinkState.enum.distinct,
] as const;

const UUID_RE = /^[0-9a-f-]{36}$/iu;

type SnapshotPortResult<T> = {
  data: T | null;
  computedAt: string | null;
};

export type BackgroundOverviewPorts = {
  readSources: () => Promise<
    SnapshotPortResult<NonNullable<SourcesOverview["data"]>>
  >;
  readQuality: () => Promise<
    SnapshotPortResult<NonNullable<QualityOverview["data"]>>
  >;
  readPulse: () => Promise<
    SnapshotPortResult<
      NonNullable<HouseholdPulse["data"]> & { runsByHour?: number[] }
    >
  >;
  readMailSearches: () => Promise<
    SnapshotPortResult<z.infer<typeof mailboxSearchesSchema>>
  >;
  resolveParty: () => Promise<{ id: LedgerPartyId; shortcode: string } | null>;
};

async function readOptionalPort<T>(
  name: string,
  fn: () => Promise<SnapshotPortResult<T>>,
): Promise<SnapshotPortResult<T>> {
  try {
    return await fn();
  } catch (error) {
    log.warn("Overview input unavailable", { input: name, error });
    return { data: null, computedAt: null };
  }
}

const n = z.number().int().nonnegative();
const str = z.string();
const strNull = z.string().nullable();
const accountBucketSchema = z.object({
  vendorAccountShortcode: str,
  vendorShortcode: str,
  vendorName: str,
  memberShortcode: str,
  memberName: str,
  done: n,
  total: n,
  openCount: n,
  countsShared: z.boolean(),
  totalAccounts: n,
});
export type AccountBucketRow = z.infer<typeof accountBucketSchema>;

const retainedSourcesSchema = sourcesOverviewData.pick({
  sources: true,
  globalEmailFunnel: true,
  mailImportQueue: true,
  mailByMember: true,
  shopTimeline: true,
  bankBalanceSheet: true,
  orderRecoveryInbox: true,
  attachmentSearch: true,
  providerGates: true,
});
const retainedQualitySchema = qualityOverviewData.pick({
  entityScorecard: true,
});

/** Holds a per-member ordinal, never the raw Google account id. */
export const mailboxSearchesSchema = z.array(
  z.object({
    memberShortcode: str,
    memberName: str,
    /** Opaque 1-based per-member ordinal; raw Google account ids never enter snapshots or responses. */
    mailboxOrdinal: z.number().int().positive(),
    lastPolledAt: strNull,
    searchesCompleted: n,
    searchesTotal: n,
  }),
);

/** Retained viewer-scoped snapshot stored in DO for live night reprojection. */
export const backgroundOverviewSnapshotSchema = z.object({
  directMember: z.boolean(),
  accountLimit: z.number().int().positive(),
  historyEnabledAt: strNull,
  inputComputedAt: z.object({
    sources: strNull,
    quality: strNull,
    pulse: strNull,
    mailSearches: strNull,
  }),
  memberUserToShortcode: z.record(str, str),
  memberNameByCode: z.record(str, str),
  mailboxes: mailboxSearchesSchema.nullable(),

  shopBackfills: z.array(
    z.object({
      memberShortcode: str,
      memberName: str,
      oldestPlacedAt: strNull,
      runStatus: strNull,
      failureCode: strNull,
    }),
  ),
  scheduledJobRuns: scheduledJobRunsSnapshotSchema.shape.runs,
  sources: retainedSourcesSchema.nullable(),
  quality: retainedQualitySchema.nullable(),
  recipesMissingNutritionCount: n.nullable(),
  activeParcelsCount: n.nullable(),
  paymentMatchStats: z
    .object({
      totalPurchaseCharges: n,
      matchedPurchaseCharges: n,
      unmatchedPurchaseCharges: n,
    })
    .nullable(),
  activeTotal: n,
  activeItems: z.array(z.custom<ActiveWorkRun>()),
  activeItemRunIds: z.record(str, str),
  activeMailImportKeys: z.array(str),
  slotHoldersById: z.record(str, z.custom<CoordinatorSlotHolder>()),
  recentEvents: z.array(z.custom<BackgroundRecentEvent>()),
  browserFailedEvents: z.array(z.custom<BackgroundRecentEvent>()),
  latestProductBrowserSuccessAt: strNull,
  stuckRunItems: z.array(z.custom<StuckWorkItem>()),
  stuckRunsTotal: n,
  otherMemberStuckWork: z.boolean(),
  chrome: z.object({
    connectedBrowsers: n,
    activeGrants: n,
    lastSeenAt: strNull,
    unattendedEnabledMembers: n,
  }),
  openQuestions: z
    .object({ totalCount: n, alertCount: n, clusterCount: n })
    .nullable(),
  itemizationAccountRows: z.array(accountBucketSchema),
  productAccountRows: z.array(accountBucketSchema),
  mailAccountRows: z.array(accountBucketSchema),
  runsByHour: z.array(z.custom<RunsByHourBucket>()).length(24),
});
export type BackgroundOverviewSnapshot = z.infer<
  typeof backgroundOverviewSnapshotSchema
>;

type RunSummaryRow = OverviewRunPhraseRow & {
  id: string;
  shortcode: string;
  startedAt: string | null;
  endedAt: string | null;
  updatedAt: string;
  durationMs: number | null;
  memberShortcode: string | null;
  vendorShortcode: string | null;
  vendorAccountShortcode: string | null;
  isActive: boolean;
  isStuck: boolean;
  isRecent: boolean;
  isSlotHolder: boolean;
  controlledByViewer: boolean;
};

type FailedBrowserReadRow = OverviewRunPhraseRow & {
  commandId: string;
  expectedHost: string;
  errorCode: string | null;
  errorMessage: string | null;
  at: string;
  durationMs: number | null;
  runShortcode: string;
  memberShortcode: string | null;
  vendorShortcode: string | null;
  vendorAccountId: string | null;
  vendorAccountShortcode: string | null;
};

/** Bounded unlinked-email-by-account SQL (hits `Email_linkState_receivedAt_live_idx`, never scans linked history). */
export function buildUnlinkedMailAccountsSql(accountLimit: number) {
  return sql`
    WITH vendor_senders AS (
      SELECT DISTINCT v.id AS "vendorId", lower(btrim(s)) AS sender
      FROM "Vendor" v, unnest(v."orderEmailSenders") s WHERE ${notDeleted("v")} AND btrim(s) <> ''
    ),
    shared_vendors AS (
      SELECT DISTINCT vs."vendorId" FROM vendor_senders vs
      JOIN (SELECT sender FROM vendor_senders GROUP BY sender HAVING count(DISTINCT "vendorId") > 1) ss ON ss.sender = vs.sender
    ),
    unlinked_related AS MATERIALIZED (
      SELECT e.id AS "emailId", e."ledgerPartyId", e."attributedVendorId", e.sender
      FROM "Email" e
      WHERE ${notDeleted("e")}
        AND e."linkState" = ANY(${textArrayParam(UNLINKED_EMAIL_STATES)})
        AND NOT e."funnelLinked" AND e.classification = ${mailboxClassification.enum.related}
    ),
    matched_emails AS (
      SELECT u."emailId", u."ledgerPartyId", u."attributedVendorId" AS "vendorId" FROM unlinked_related u WHERE u."attributedVendorId" IS NOT NULL
      UNION ALL
      SELECT u."emailId", u."ledgerPartyId", vs."vendorId" FROM unlinked_related u
      JOIN vendor_senders vs ON ${senderAddressSql(sql`u.sender`)} = vs.sender WHERE u."attributedVendorId" IS NULL
    ),
    per_account AS (
      SELECT va.shortcode AS "vendorAccountShortcode", v.shortcode AS "vendorShortcode",
        v.name AS "vendorName", lp.shortcode AS "memberShortcode", lp.name AS "memberName",
        count(me."emailId")::int AS "openCount", (sv."vendorId" IS NOT NULL) AS "countsShared"
      FROM "VendorAccount" va
      JOIN "Vendor" v ON v.id = va."vendorId" AND ${notDeleted("v")}
      JOIN "LedgerParty" lp ON lp.id = va."ledgerPartyId" AND ${notDeleted("lp")}
      JOIN matched_emails me ON me."ledgerPartyId" = va."ledgerPartyId" AND me."vendorId" = va."vendorId"
      LEFT JOIN shared_vendors sv ON sv."vendorId" = v.id WHERE ${notDeleted("va")}
      GROUP BY va.id, va.shortcode, v.shortcode, v.name, lp.shortcode, lp.name, sv."vendorId"
    ),
    ranked AS (
      SELECT *, row_number() OVER (PARTITION BY "memberShortcode" ORDER BY "openCount" DESC, "vendorName" ASC, "vendorAccountShortcode" ASC) AS rn,
        count(*) OVER (PARTITION BY "memberShortcode")::int AS "totalAccounts" FROM per_account
    )
    SELECT "vendorAccountShortcode", "vendorShortcode", "vendorName", "memberShortcode", "memberName",
      0::int AS done, "openCount" AS total, "openCount", "countsShared", "totalAccounts"
    FROM ranked WHERE rn <= ${accountLimit} ORDER BY "memberShortcode", rn`;
}

/** Bounded indexed recent-Run selection SQL (each branch capped before union). */
function buildBoundedRecentRunsSql(
  viewerUserId: string,
  recentCutoffIso: string,
  limit = RECENT_RUN_LIMIT,
) {
  return sql`
    SELECT id FROM (
      (
        SELECT r.id, r."endedAt" AS sort_at FROM "Run" r
        WHERE ${notDeleted("r")} AND r."retiredAt" IS NULL
          AND r.status IN (${runStatus.enum.completed}, ${runStatus.enum.failed}, ${runStatus.enum.cancelled}, ${runStatus.enum.dispatch_failed}, ${runStatus.enum.needs_review})
          AND r."endedAt" >= ${recentCutoffIso}::timestamp AND ${workRunVisibleTo(sql`r`, viewerUserId)}
        ORDER BY r."endedAt" DESC, r.id DESC
        LIMIT ${limit}
      )
      UNION ALL
      (
        SELECT r.id, r."updatedAt" AS sort_at FROM "Run" r
        WHERE ${notDeleted("r")} AND r."retiredAt" IS NULL
          AND r.status IN (${runStatus.enum.failed}, ${runStatus.enum.dispatch_failed}, ${runStatus.enum.paused_auth})
          AND r."updatedAt" >= ${recentCutoffIso}::timestamp AND ${workRunVisibleTo(sql`r`, viewerUserId)}
        ORDER BY r."updatedAt" DESC, r.id DESC
        LIMIT ${limit}
      )
      UNION ALL
      (
        SELECT r.id, coalesce(r."startedAt", r."createdAt") AS sort_at FROM "Run" r
        WHERE ${notDeleted("r")} AND r."retiredAt" IS NULL
          AND r.status = ${runStatus.enum.running} AND ${workRunVisibleTo(sql`r`, viewerUserId)}
        ORDER BY r."startedAt" DESC NULLS LAST, r.id DESC
        LIMIT ${limit}
      )
    ) bounded_recent
    GROUP BY id ORDER BY max(sort_at) DESC NULLS LAST, id DESC LIMIT ${limit}`;
}

/** Real overview Run summary query (exported for EXPLAIN index tests). */
export function buildOverviewRunRowsSql(params: {
  viewerUserId: string;
  recentCutoffIso: string;
  now: Date;
  coordinatorHolderIds: readonly string[];
}) {
  const holderFilterSql =
    params.coordinatorHolderIds.length > 0
      ? sql`r.id = ANY(${uuidArrayParam([...params.coordinatorHolderIds])})`
      : sql`false`;
  return sql`
    WITH active_ids AS (
      SELECT r.id FROM "Run" r WHERE ${notDeleted("r")} AND r."retiredAt" IS NULL AND r.status = ${runStatus.enum.running} AND ${workRunVisibleTo(sql`r`, params.viewerUserId)}
      ORDER BY r."endedAt" DESC NULLS LAST, r.id DESC LIMIT ${ACTIVE_RUN_LIMIT}
    ),
    recent_ids AS (${buildBoundedRecentRunsSql(params.viewerUserId, params.recentCutoffIso)}),
    stuck_ids AS (
      SELECT r.id FROM "Run" r WHERE ${stuckRunWhere(params.now)} AND ${workRunVisibleTo(sql`r`, params.viewerUserId)}
      ORDER BY r."updatedAt" DESC, r.id DESC LIMIT ${STUCK_ITEM_LIMIT}
    ),
    slot_ids AS (
      SELECT r.id FROM "Run" r WHERE ${notDeleted("r")} AND ${holderFilterSql} AND ${workRunVisibleTo(sql`r`, params.viewerUserId)}
    ),
    union_ids AS (SELECT id FROM active_ids UNION SELECT id FROM recent_ids UNION SELECT id FROM stuck_ids UNION SELECT id FROM slot_ids)
    SELECT r.id::text AS id, r.shortcode, ${OVERVIEW_RUN_PHRASE_COLUMNS_SQL},
      ${isoTimestampSql(sql`r."startedAt"`)} AS "startedAt", ${isoTimestampSql(sql`r."endedAt"`)} AS "endedAt",
      ${isoTimestampSql(sql`r."updatedAt"`)} AS "updatedAt",
      CASE WHEN r."endedAt" IS NOT NULL AND r."startedAt" IS NOT NULL THEN greatest(0, round(extract(epoch FROM r."endedAt" - r."startedAt") * 1000))::int END AS "durationMs",
      ${runStalledSql({ now: params.now, alias: "r" })} AS stalled,
      (r.id IN (SELECT id FROM active_ids)) AS "isActive",
      (r.id IN (SELECT id FROM stuck_ids)) AS "isStuck",
      (r.id IN (SELECT id FROM recent_ids)) AS "isRecent",
      (r.id IN (SELECT id FROM slot_ids)) AS "isSlotHolder",
      coalesce(${workflowRunControlledBy(sql`r."actorUserId"`, sql`lp."userId"`, params.viewerUserId)}, false) AS "controlledByViewer"
    FROM union_ids ids JOIN "Run" r ON r.id = ids.id ${OVERVIEW_RUN_PHRASE_JOINS_SQL}
    ORDER BY coalesce(r."endedAt", r."updatedAt", r."createdAt") DESC, r.id DESC`;
}

async function readActiveParcelsCount(
  db: Database,
  now: Date,
): Promise<number | null> {
  try {
    const today = sql`${householdLocalDate(now)}::date`;
    const { rows } = await repositoryQueries(db).execute<{ count: number }>(sql`
      WITH obs AS (
        SELECT e."shipmentId",
          (array_agg(e.kind ${shipmentObservationOrderSql}) FILTER (WHERE e.forecast IS NOT TRUE))[1] AS status,
          (array_agg(coalesce(e.day, (e."lastSeenAt" AT TIME ZONE 'UTC' AT TIME ZONE ${HOUSEHOLD_TIMEZONE})::date) ${shipmentObservationOrderSql}) FILTER (WHERE e.forecast IS NOT TRUE))[1] AS "statusDay",
          ${shipmentObservationEtaDaySql} AS eta,
          bool_or(e.forecast IS NOT TRUE AND e."isTerminal") AS terminal
        FROM (${shipmentObservationRowsSql}) e
        GROUP BY e."shipmentId"
      )
      SELECT count(*)::int AS count FROM obs t JOIN "Shipment" s ON s.id = t."shipmentId"
      WHERE ${notDeleted("s")} AND s.purpose NOT IN (${shipmentPurpose.enum.outgoing}, ${shipmentPurpose.enum.return})
        AND ${activeShipmentPredicateSql("t", today)}`);
    return rows[0]?.count ?? 0;
  } catch (error) {
    log.warn("Overview input unavailable", {
      input: "active parcel count",
      error,
    });
    return null;
  }
}

async function readPaymentMatchStats(db: Database) {
  try {
    const { rows } = await repositoryQueries(db).execute<{
      total: number;
      matched: number;
    }>(sql`
      SELECT count(*)::int AS total,
        count(*) FILTER (
          WHERE EXISTS (SELECT 1 FROM "FinancialTransactionAllocation" a JOIN "Purchase" p ON p.id = a."purchaseId" AND ${notDeleted("p")} WHERE a."transactionId" = t.id AND ${notDeleted("a")})
             OR EXISTS (SELECT 1 FROM "Expense" e WHERE e."bookingTransactionCode" = t.shortcode AND ${notDeleted("e")})
        )::int AS matched
      FROM "FinancialTransaction" t
      WHERE ${notDeleted("t")} AND t.kind = ${financialTransactionKind.enum.purchase}
        AND t.status NOT IN (${financialTransactionStatus.enum.void}, ${financialTransactionStatus.enum.expected})`);
    const total = rows[0]?.total ?? 0;
    const matched = rows[0]?.matched ?? 0;
    return {
      totalPurchaseCharges: total,
      matchedPurchaseCharges: matched,
      unmatchedPurchaseCharges: Math.max(0, total - matched),
    };
  } catch (error) {
    log.warn("Overview input unavailable", {
      input: "payment match totals",
      error,
    });
    return null;
  }
}

async function readClockRunsByHour(
  db: Database,
  viewerUserId: string,
  now: Date,
): Promise<RunsByHourBucket[]> {
  const firstHourMs =
    Math.floor(now.getTime() / HOUR_MS) * HOUR_MS - 23 * HOUR_MS;
  const firstHourIso = new Date(firstHourMs).toISOString();
  const { rows } = await repositoryQueries(db).execute<{
    bucket: number;
    count: number;
  }>(sql`
    SELECT floor(extract(epoch FROM (date_trunc('hour', r."startedAt") - ${firstHourIso}::timestamp)) / 3600)::int AS bucket, count(*)::int AS count
    FROM "Run" r
    WHERE ${notDeleted("r")} AND r."retiredAt" IS NULL AND r.routine IN (true, false)
      AND r."startedAt" >= ${firstHourIso}::timestamp AND r."startedAt" <= ${now.toISOString()}::timestamp
      AND ${workRunVisibleTo(sql`r`, viewerUserId)}
    GROUP BY 1`);
  const counts = new Map(rows.map((r) => [r.bucket, r.count]));
  return Array.from({ length: 24 }, (_, i) => {
    const hourDate = new Date(firstHourMs + i * HOUR_MS);
    const localHour = householdHour(hourDate);
    return {
      hourStart: hourDate.toISOString(),
      count: Math.max(0, counts.get(i) ?? 0),
      quiet: localHour >= QUIET_HOURS_START || localHour < QUIET_HOURS_END,
      partial: i === 23,
    };
  });
}

async function readOpenQuestionsSummary(
  db: Database,
  direct: boolean,
  viewerPartyId: LedgerPartyId | null,
): Promise<BackgroundOverviewSnapshot["openQuestions"]> {
  try {
    const scopeParty = direct ? viewerPartyId : null;
    const directScope = direct && viewerPartyId !== null;
    const counts = await countOpenNeedsYouQuestions(
      db,
      scopeParty,
      null,
      directScope,
    );
    const [clusterRow] = await repositoryQueries(db)
      .select({
        clusterCount: sql<number>`count(DISTINCT ${needsYouQuestion.clusterKey})::int`,
      })
      .from(needsYouQuestion)
      .where(
        openNeedsYouInScope({
          memberPartyId: scopeParty,
          directMember: directScope,
        }),
      );
    return {
      totalCount: counts.totalCount,
      alertCount: counts.alertCount,
      clusterCount: clusterRow?.clusterCount ?? 0,
    };
  } catch (error) {
    log.warn("Overview input unavailable", { input: "open questions", error });
    return null;
  }
}

function shapeRunRows(
  runRows: readonly RunSummaryRow[],
  failedBrowserReads: readonly FailedBrowserReadRow[],
  viewer: ActorContext,
  viewerPartyId: string | null,
) {
  const activeItemRunIds: Record<string, string> = {};
  const slotHoldersById: Record<string, CoordinatorSlotHolder> = {};
  const activeItems: ActiveWorkRun[] = [];
  const runRecentEvents: BackgroundRecentEvent[] = [];
  const stuckRunItems: StuckWorkItem[] = [];

  for (const row of runRows) {
    const desc = describeOverviewRun(row, viewer, viewerPartyId);
    const runCode = parseShortcodeFor("run", row.shortcode);
    const parsedPurpose = runPurpose.safeParse(row.purpose);
    if (row.isActive || row.isSlotHolder) {
      slotHoldersById[row.id] = {
        runId: runCode,
        purpose: row.purpose,
        goalId: desc.goalId,
        goalLabel: desc.goalLabel,
        subject: desc.subject,
        memberShortcode: safePartyCode(row.memberShortcode),
      };
    }
    if (row.isActive) {
      activeItemRunIds[runCode] = row.id;
      activeItems.push({
        runId: runCode,
        purpose: parsedPurpose.success ? parsedPurpose.data : "background",
        goalId: desc.goalId,
        goalLabel: desc.goalLabel,
        subject: desc.subject,
        reason: desc.reason,
        startedAt: row.startedAt,
        memberShortcode: safePartyCode(row.memberShortcode),
        vendorAccountId: safeAccountCode(row.vendorAccountShortcode),
        vendorId: safeVendorCode(row.vendorShortcode),
        holdsCoordinatorSlot: false,
        stalled: row.stalled ?? false,
      });
    }
    if (row.isRecent) {
      runRecentEvents.push({
        id: `run:${row.shortcode}`,
        kind: "run",
        at: row.endedAt ?? row.updatedAt,
        goalId: desc.goalId,
        goalLabel: desc.goalLabel,
        subject: desc.subject,
        reason: desc.reason,
        outcome: desc.outcome,
        status: row.status,
        error: desc.error,
        durationMs: row.durationMs,
        runId: runCode,
        predecessorRunId: safeRunCode(row.predecessorShortcode),
        parentRunId: safeRunCode(row.parentShortcode),
        vendorAccountId: safeAccountCode(row.vendorAccountShortcode),
        vendorId: safeVendorCode(row.vendorShortcode),
        memberShortcode: safePartyCode(row.memberShortcode),
        redirectOrigin: desc.redirectOrigin,
      });
    }
    if (row.isStuck) {
      stuckRunItems.push({
        kind: row.purpose,
        goalId: desc.goalId,
        goalLabel: desc.goalLabel,
        runId: runCode,
        subject: desc.subject,
        reason:
          row.failureCode === AGENT_AUTHORIZATION_REQUIRED
            ? AGENT_AUTHORIZATION_WAIT
            : row.status === runStatus.enum.paused_auth
              ? "Sign-in required"
              : row.status === runStatus.enum.running
                ? "Stalled without a recent heartbeat"
                : failureCodeTitle(row.failureCode),
        error: desc.error,
        at: row.updatedAt,
        controlledByViewer: row.controlledByViewer,
        needsMemberAction:
          row.failureCode === AGENT_AUTHORIZATION_REQUIRED ||
          row.status === runStatus.enum.paused_auth,
      });
    }
  }

  const browserFailedEvents: BackgroundRecentEvent[] = failedBrowserReads.map(
    (row) => {
      const desc = describeOverviewRun(row, viewer, viewerPartyId);
      const stopCode = captureStopCode.safeParse(row.errorCode);
      const errText = row.errorMessage
        ? sanitizeRunErrorText(row.errorMessage)
        : stopCode.success
          ? captureStopExplanation[stopCode.data]
          : row.errorCode
            ? `Browser read failed (${row.errorCode.replaceAll("_", " ")})`
            : "Browser read failed";
      return {
        id: `browser:${row.commandId}`,
        kind: "browser_read_failed",
        at: row.at,
        goalId: desc.goalId,
        goalLabel: desc.goalLabel,
        subject: `${row.vendorName ?? row.expectedHost} · ${desc.subject}`,
        reason: desc.reason,
        outcome: errText,
        status: "failed",
        error: errText,
        durationMs: row.durationMs,
        runId: parseShortcodeFor("run", row.runShortcode),
        predecessorRunId: safeRunCode(row.predecessorShortcode),
        parentRunId: null,
        vendorAccountId: safeAccountCode(row.vendorAccountShortcode),
        vendorId: safeVendorCode(row.vendorShortcode),
        memberShortcode: safePartyCode(row.memberShortcode),
        redirectOrigin: desc.redirectOrigin,
      };
    },
  );

  return {
    activeItemRunIds,
    slotHoldersById,
    activeItems,
    browserFailedEvents,
    stuckRunItems,
    recentEvents: [...runRecentEvents, ...browserFailedEvents]
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
      .slice(0, 30),
  };
}

function extractFrozenOrderMailIds(runs: readonly RunSummaryRow[]): string[] {
  const ids = new Set<string>();
  for (const r of runs) {
    if (typeof r.input !== "object" || r.input === null) continue;
    const sources = (r.input as Record<string, unknown>).sources;
    if (!Array.isArray(sources)) continue;
    for (const s of sources) {
      const id =
        typeof s === "object" && s !== null
          ? (s as Record<string, unknown>).orderMailId
          : null;
      if (typeof id === "string" && UUID_RE.test(id)) ids.add(id);
    }
  }
  return [...ids];
}

/**
 * Search progress per mailbox over the same targets discovery and Mail coverage
 * use. Listing targets scans related mail senders, so callers cache this read.
 */
export async function readMailboxSearches(
  db: Database,
  now: Date = new Date(),
): Promise<z.infer<typeof mailboxSearchesSchema>> {
  const q = repositoryQueries(db);
  const mailboxMembers = await listMemberMailboxes(db);
  const chargeSummaries = await listUnallocatedChargeSummaries(
    db,
    householdLocalDate(now),
  );
  const cursorRows = await q
    .select({
      ledgerPartyId: mailboxCursor.ledgerPartyId,
      mailboxId: mailboxCursor.mailboxId,
      lastPolledAt: mailboxCursor.lastPolledAt,
      coverage: mailboxCursor.coverage,
    })
    .from(mailboxCursor)
    .where(eq(mailboxCursor.provider, "gmail"));
  const cursorByKey = new Map(
    cursorRows.map((row) => [`${row.ledgerPartyId}:${row.mailboxId}`, row]),
  );
  const syncTargets = await listGmailSyncTargets(db, undefined, undefined, {
    members: mailboxMembers,
    chargeSummaries,
    today: householdLocalDate(now),
  });
  const ordinalByMember = new Map<string, number>();
  return mailboxMembers.map((mb) => {
    const mailboxOrdinal = (ordinalByMember.get(mb.memberShortcode) ?? 0) + 1;
    ordinalByMember.set(mb.memberShortcode, mailboxOrdinal);
    const cursor = cursorByKey.get(`${mb.ledgerPartyId}:${mb.mailboxId}`);
    const target = syncTargets.find(
      (t) =>
        t.ledgerPartyId === mb.ledgerPartyId && t.mailboxId === mb.mailboxId,
    );
    const sums = sumMailSearchProgress(
      cursor?.coverage
        ? (mailboxCoverage.safeParse(cursor.coverage).data ?? null)
        : null,
      target?.scopedQueries ?? [],
      target?.recentChargeKeys,
    );
    return {
      memberShortcode: mb.memberShortcode,
      memberName: mb.name,
      mailboxOrdinal,
      lastPolledAt: cursor?.lastPolledAt?.toISOString() ?? null,
      searchesCompleted: sums.completed,
      searchesTotal: sums.total,
    };
  });
}

async function loadLatestMatchingProductBrowserSuccessAt(
  db: Database,
  viewer: ActorContext,
  viewerPartyId: LedgerPartyId,
  recentCutoff: string,
  failedBrowserReads: readonly FailedBrowserReadRow[],
): Promise<string | null> {
  const newestProductFail = failedBrowserReads.find(
    (row) =>
      describeOverviewRun(row, viewer, viewerPartyId).goalId ===
      "research_products",
  );
  if (!newestProductFail) return null;
  const targetProductId =
    typeof newestProductFail.input === "object" &&
    newestProductFail.input !== null &&
    typeof (newestProductFail.input as Record<string, unknown>).productId ===
      "string"
      ? ((newestProductFail.input as Record<string, unknown>)
          .productId as string)
      : null;
  const storeMatchSql = newestProductFail.vendorAccountId
    ? sql`r."vendorAccountId" = ${newestProductFail.vendorAccountId}::uuid`
    : newestProductFail.vendorId
      ? sql`r."vendorId" = ${newestProductFail.vendorId}::uuid`
      : sql`lower(cmd."expectedHost") = lower(${newestProductFail.expectedHost})`;
  const targetMatchSql = targetProductId
    ? sql`AND r.input->>'productId' = ${targetProductId}`
    : sql``;
  return (
    (
      await repositoryQueries(db).execute<{ at: string | null }>(sql`
        SELECT ${isoTimestampSql(sql`max(cmd."completedAt")`)} AS at
        FROM "BrowserAgentCommand" cmd JOIN "Run" r ON r.id = cmd."runId" AND ${notDeleted("r")}
        WHERE cmd."ledgerPartyId" = ${viewerPartyId}::uuid
          AND cmd.status = ${"completed"}
          AND cmd."expiresAt" >= ${recentCutoff}::timestamp
          AND cmd.observation IS NOT NULL
          AND cmd.observation->'challenge'->>'detected' = 'false'
          AND cmd.observation->'incomplete' IS NULL
          AND r."actorUserId" = ${viewer.userId}
          AND r."ledgerPartyId" = ${viewerPartyId}::uuid
          AND r.purpose = ${newestProductFail.purpose}
          AND ${storeMatchSql}
          ${targetMatchSql}`)
    ).rows[0]?.at ?? null
  );
}

/** Reads in flight at once: the interactive pool holds four connections. */
const OVERVIEW_READ_CONCURRENCY = 3;

/** Await every read before failing, so none outlives the request's database scope. */
async function settleAll<T extends readonly unknown[] | []>(reads: T) {
  await Promise.allSettled(reads);
  return Promise.all(reads);
}

/** Load daytime DB inputs for the Durable Object overview snapshot. */
export async function loadBackgroundOverviewSnapshot(
  db: Database,
  viewer: ActorContext,
  ports: BackgroundOverviewPorts,
  gate: CronGateStatus | null,
  accountLimit: number,
  now: Date,
): Promise<BackgroundOverviewSnapshot> {
  const q = repositoryQueries(db);
  const direct = isDirectMember(viewer);
  const recentCutoff = new Date(
    now.getTime() - RECENT_WINDOW_DAYS * 86_400_000,
  ).toISOString();

  const limiter = createConcurrencyLimiter(OVERVIEW_READ_CONCURRENCY);
  const { signal } = new AbortController();
  const read = <T>(work: () => Promise<T>) => limiter.run(work, signal);

  const [
    viewerParty,
    sourcesRes,
    qualityRes,
    pulseRes,
    mailSearchesRes,
    scheduledJobRuns,
    activeMembers,
    mailSettings,
  ] = await settleAll([
    read(async () => (direct ? await ports.resolveParty() : null)),
    read(() => readOptionalPort("sources", ports.readSources)),
    read(() => readOptionalPort("quality", ports.readQuality)),
    read(() => readOptionalPort("pulse", ports.readPulse)),
    read(() => readOptionalPort("mail searches", ports.readMailSearches)),
    read(() => loadScheduledJobRuns(db)),
    read(async () =>
      q
        .select({
          id: ledgerParty.id,
          shortcode: ledgerParty.shortcode,
          name: ledgerParty.name,
          userId: ledgerParty.userId,
        })
        .from(ledgerParty)
        .where(
          and(
            notDeleted(ledgerParty),
            eq(ledgerParty.kind, "member"),
            isNotNull(ledgerParty.userId),
          ),
        )
        .orderBy(ledgerParty.name, ledgerParty.shortcode),
    ),
    read(() => readMailImportSettings(db)),
  ]);
  const sources = sourcesRes.data;
  const quality = qualityRes.data;
  const pulse = pulseRes.data;

  const memberUserToShortcode: Record<string, string> = {};
  const memberNameByCode: Record<string, string> = {};
  for (const m of activeMembers) {
    if (m.userId) memberUserToShortcode[m.userId] = m.shortcode;
    memberNameByCode[m.shortcode] = m.name;
  }

  // Reuse `readMemberShopBackfillStatus` + `sources.shopTimeline.recentWindows`.
  const receiptFloorByMember = new Map<string, string>();
  for (const w of sources?.shopTimeline.recentWindows ?? []) {
    const existing = receiptFloorByMember.get(w.ledgerPartyId);
    if (!existing || w.windowFrom < existing)
      receiptFloorByMember.set(w.ledgerPartyId, w.windowFrom);
  }
  const loadShopBackfills = async () => {
    const shopBackfills: BackgroundOverviewSnapshot["shopBackfills"] = [];
    for (const member of activeMembers) {
      const status = await readMemberShopBackfillStatus(db, member.id);
      const floor = receiptFloorByMember.get(member.shortcode) ?? null;
      if (!status && !floor) continue;
      shopBackfills.push({
        memberShortcode: member.shortcode,
        memberName: member.name,
        oldestPlacedAt: status?.oldestPlacedAt ?? floor,
        runStatus: status?.status ?? null,
        failureCode: status?.failureCode ?? null,
      });
    }
    return shopBackfills;
  };

  const coordinatorHolderIds = (
    gate?.activeSlotHolders?.[COORDINATOR_SLOT_POOL] ?? []
  ).filter((id) => UUID_RE.test(id));

  const loadRuns = async () => {
    const runRows = (
      await q.execute<RunSummaryRow>(
        buildOverviewRunRowsSql({
          viewerUserId: viewer.userId,
          recentCutoffIso: recentCutoff,
          now,
          coordinatorHolderIds,
        }),
      )
    ).rows;

    const activeMailRuns = runRows.filter(
      (r) => r.isActive && r.purpose === runPurpose.enum.mail_import,
    );
    const activeMailRunIds = activeMailRuns.map((r) => r.id);
    const activeMailImportKeySet = new Set<string>(
      activeMailRuns
        .filter((r) => r.memberShortcode && r.vendorShortcode)
        .map((r) => `${r.memberShortcode}:${r.vendorShortcode}`),
    );
    if (activeMailRunIds.length > 0) {
      const frozenOrderMailIds = extractFrozenOrderMailIds(activeMailRuns);
      const activeMailVendors = (
        await q.execute<{
          memberShortcode: string;
          vendorShortcode: string;
        }>(sql`
          WITH roster AS (
            SELECT e."ledgerPartyId", e."attributedVendorId", e.sender
            FROM "Email" e WHERE ${notDeleted("e")} AND e."runId" = ANY(${uuidArrayParam(activeMailRunIds)})
            UNION
            SELECT e."ledgerPartyId", e."attributedVendorId", e.sender
            FROM "Email" e WHERE ${notDeleted("e")} AND e."orderMailId" = ANY(${uuidArrayParam(frozenOrderMailIds)})
          )
          SELECT DISTINCT lp.shortcode AS "memberShortcode", v.shortcode AS "vendorShortcode"
          FROM roster
          JOIN "LedgerParty" lp ON lp.id = roster."ledgerPartyId" AND ${notDeleted("lp")}
          JOIN "Vendor" v ON ${notDeleted("v")} AND (
            v.id = roster."attributedVendorId"
            OR (roster."attributedVendorId" IS NULL AND EXISTS (
              SELECT 1 FROM unnest(v."orderEmailSenders") s
              WHERE lower(btrim(s)) = ${senderAddressSql(sql`roster.sender`)}
            ))
          )`)
      ).rows;
      for (const row of activeMailVendors)
        activeMailImportKeySet.add(
          `${row.memberShortcode}:${row.vendorShortcode}`,
        );
    }
    return { runRows, activeMailImportKeySet };
  };

  const loadTotals = async () => {
    const totalsRow = (
      await q.execute<{
        other: boolean;
        activeTotal: number;
        stuckTotal: number;
      }>(sql`
        SELECT
          EXISTS (SELECT 1 FROM "Run" r WHERE ${notDeleted("r")} AND ${stuckRunWhere(now)} AND NOT (${workRunVisibleTo(sql`r`, viewer.userId)})) AS other,
          (SELECT count(*)::int FROM "Run" r WHERE ${notDeleted("r")} AND r."retiredAt" IS NULL AND r.status = ${runStatus.enum.running} AND ${workRunVisibleTo(sql`r`, viewer.userId)}) AS "activeTotal",
          (SELECT count(*)::int FROM "Run" r WHERE ${notDeleted("r")} AND ${stuckRunWhere(now)} AND ${workRunVisibleTo(sql`r`, viewer.userId)}) AS "stuckTotal"`)
    ).rows[0];
    return totalsRow;
  };

  const loadBrowserReads = async () => {
    let failedBrowserReads: FailedBrowserReadRow[] = [];
    let latestProductBrowserSuccessAt: string | null = null;
    if (direct && viewerParty) {
      failedBrowserReads = (
        await q.execute<FailedBrowserReadRow>(sql`
          SELECT cmd.id::text AS "commandId", cmd."expectedHost", cmd."errorCode", cmd."errorMessage",
            ${isoTimestampSql(sql`coalesce(cmd."completedAt", cmd."updatedAt", cmd."createdAt")`)} AS at,
            CASE WHEN cmd."completedAt" IS NOT NULL THEN greatest(0, round(extract(epoch FROM cmd."completedAt" - cmd."createdAt") * 1000))::int END AS "durationMs",
            r.shortcode AS "runShortcode", r."vendorAccountId"::text AS "vendorAccountId", ${OVERVIEW_RUN_PHRASE_COLUMNS_SQL}
          FROM "BrowserAgentCommand" cmd
          JOIN "Run" r ON r.id = cmd."runId" AND ${notDeleted("r")} ${OVERVIEW_RUN_PHRASE_JOINS_SQL}
          WHERE cmd."ledgerPartyId" = ${viewerParty.id}::uuid AND cmd.status = ${"failed"} AND cmd."expiresAt" >= ${recentCutoff}::timestamp
            AND r."actorUserId" = ${viewer.userId} AND r."ledgerPartyId" = ${viewerParty.id}::uuid AND ${workRunVisibleTo(sql`r`, viewer.userId)}
          ORDER BY coalesce(cmd."completedAt", cmd."updatedAt", cmd."createdAt") DESC, cmd.id DESC LIMIT ${RECENT_FAILED_CHROME_LIMIT}`)
      ).rows;
      latestProductBrowserSuccessAt =
        await loadLatestMatchingProductBrowserSuccessAt(
          db,
          viewer,
          viewerParty.id,
          recentCutoff,
          failedBrowserReads,
        );
    }
    return { failedBrowserReads, latestProductBrowserSuccessAt };
  };

  const loadChromeGrants = async () => {
    const [chromeGrantRow] = await q
      .select({
        activeGrants: sql<number>`count(*)::int`,
        connectedBrowsers: sql<number>`count(DISTINCT ${browserCompanionGrant.installationId})::int`,
        lastSeenAt: sql<
          string | null
        >`${isoTimestampSql(sql`max(${browserCompanionGrant.lastSeenAt})`)}`,
      })
      .from(browserCompanionGrant)
      .where(isNull(browserCompanionGrant.revokedAt));
    return chromeGrantRow;
  };

  const purchaseRulesVersion = storedEntryFor("purchase").rulesVersion;
  const productRulesVersion = storedEntryFor("product").rulesVersion;
  const loadItemizationAccounts = async () => {
    const itemizationAccountRows = (
      await q.execute<AccountBucketRow>(sql`
        WITH per_account AS (
          SELECT va.shortcode AS "vendorAccountShortcode", v.shortcode AS "vendorShortcode",
            v.name AS "vendorName", lp.shortcode AS "memberShortcode", lp.name AS "memberName",
            count(*) FILTER (WHERE q.checks->>'purchase_itemization' IS NOT NULL AND q.checks->>'purchase_itemization' IS DISTINCT FROM ${checkState.not_applicable})::int AS total,
            count(*) FILTER (WHERE q.checks->>'purchase_itemization' = ${checkState.gap})::int AS "openCount"
          FROM "VendorAccount" va
          JOIN "Vendor" v ON v.id = va."vendorId" AND ${notDeleted("v")}
          JOIN "LedgerParty" lp ON lp.id = va."ledgerPartyId" AND ${notDeleted("lp")}
          JOIN "Purchase" p ON p."vendorAccountId" = va.id AND ${notDeleted("p")}
          JOIN "QualitySnapshot" q ON q."entityId" = p.id AND q.kind = ${"purchase"} AND q."rulesVersion" = ${purchaseRulesVersion}
          WHERE ${notDeleted("va")}
          GROUP BY va.id, va.shortcode, v.shortcode, v.name, lp.shortcode, lp.name
          HAVING count(*) FILTER (WHERE q.checks->>'purchase_itemization' = ${checkState.gap}) > 0
        )
        SELECT "vendorAccountShortcode", "vendorShortcode", "vendorName", "memberShortcode", "memberName",
          greatest(0, total - "openCount")::int AS done, total, "openCount", false AS "countsShared", count(*) OVER ()::int AS "totalAccounts"
        FROM per_account ORDER BY "openCount" DESC, "vendorName" ASC, "vendorAccountShortcode" ASC LIMIT ${accountLimit}`)
    ).rows;
    return itemizationAccountRows;
  };

  const incompleteProductSql = sql`NOT (${PRODUCT_COMPLETE_SQL})`;
  const loadProductAccounts = async () => {
    const productAccountRows = (
      await q.execute<AccountBucketRow>(sql`
        WITH account_products AS MATERIALIZED (
          SELECT DISTINCT p."vendorAccountId", e."productId" FROM "Expense" e
          JOIN "Purchase" p ON p.id = e."purchaseId" AND ${notDeleted("p")}
          JOIN "Product" pr ON pr.id = e."productId" AND ${notDeleted("pr")}
          WHERE ${notDeleted("e")} AND p."vendorAccountId" IS NOT NULL AND e."productId" IS NOT NULL
        ),
        shared_products AS (SELECT "productId" FROM account_products GROUP BY "productId" HAVING count(DISTINCT "vendorAccountId") > 1),
        waits AS MATERIALIZED (
          SELECT w."entityId", to_jsonb(array_agg(w."check")) AS checks FROM "DataException" w
          WHERE ${waitingQualitySql(sql`w`)} AND w."entityId" IN (SELECT DISTINCT "productId" FROM account_products) GROUP BY w."entityId"
        ),
        per_account AS (
          SELECT va.shortcode AS "vendorAccountShortcode", v.shortcode AS "vendorShortcode",
            v.name AS "vendorName", lp.shortcode AS "memberShortcode", lp.name AS "memberName",
            count(ap."productId")::int AS total,
            count(ap."productId") FILTER (WHERE ${PRODUCT_COMPLETE_SQL})::int AS done,
            count(ap."productId") FILTER (WHERE ${incompleteProductSql})::int AS "openCount",
            bool_or(sp."productId" IS NOT NULL) AS "countsShared"
          FROM account_products ap
          JOIN "VendorAccount" va ON va.id = ap."vendorAccountId" AND ${notDeleted("va")}
          JOIN "Vendor" v ON v.id = va."vendorId" AND ${notDeleted("v")}
          JOIN "LedgerParty" lp ON lp.id = va."ledgerPartyId" AND ${notDeleted("lp")}
          LEFT JOIN "QualitySnapshot" q ON q."entityId" = ap."productId" AND q.kind = ${"product"} AND q."rulesVersion" = ${productRulesVersion}
          LEFT JOIN waits w ON w."entityId" = ap."productId"
          LEFT JOIN shared_products sp ON sp."productId" = ap."productId"
          GROUP BY va.id, va.shortcode, v.shortcode, v.name, lp.shortcode, lp.name
          HAVING count(ap."productId") FILTER (WHERE ${incompleteProductSql}) > 0
        )
        SELECT "vendorAccountShortcode", "vendorShortcode", "vendorName", "memberShortcode", "memberName",
          done, total, "openCount", coalesce("countsShared", false) AS "countsShared", count(*) OVER ()::int AS "totalAccounts"
        FROM per_account ORDER BY "openCount" DESC, "vendorName" ASC, "vendorAccountShortcode" ASC LIMIT ${accountLimit}`)
    ).rows;
    return productAccountRows;
  };

  const loadMailAccounts = async () =>
    (
      await q.execute<AccountBucketRow>(
        buildUnlinkedMailAccountsSql(accountLimit),
      )
    ).rows;

  const [
    { runRows, activeMailImportKeySet },
    productAccountRows,
    itemizationAccountRows,
    mailAccountRows,
    { failedBrowserReads, latestProductBrowserSuccessAt },
    totalsRow,
    shopBackfills,
    chromeGrantRow,
    unattendedEnabledMembers,
    openQuestions,
    activeParcelsCount,
    paymentMatchStats,
    runsByHour,
  ] = await settleAll([
    read(loadRuns),
    read(loadProductAccounts),
    read(loadItemizationAccounts),
    read(loadMailAccounts),
    read(loadBrowserReads),
    read(loadTotals),
    read(loadShopBackfills),
    read(loadChromeGrants),
    read(() => countUnattendedEnabledMembers(db)),
    read(() => readOpenQuestionsSummary(db, direct, viewerParty?.id ?? null)),
    read(() => readActiveParcelsCount(db, now)),
    read(() => readPaymentMatchStats(db)),
    read(() => readClockRunsByHour(db, viewer.userId, now)),
  ]);

  const shaped = shapeRunRows(
    runRows,
    failedBrowserReads,
    viewer,
    viewerParty?.id ?? null,
  );

  return {
    directMember: direct,
    accountLimit,
    historyEnabledAt: mailSettings.historyEnabledAt,
    inputComputedAt: {
      sources: sourcesRes.computedAt,
      quality: qualityRes.computedAt,
      pulse: pulseRes.computedAt,
      mailSearches: mailSearchesRes.computedAt,
    },
    memberUserToShortcode,
    memberNameByCode,
    mailboxes: mailSearchesRes.data,
    shopBackfills,
    scheduledJobRuns,
    sources: sources ? retainedSourcesSchema.parse(sources) : null,
    quality: quality ? retainedQualitySchema.parse(quality) : null,
    recipesMissingNutritionCount:
      pulse?.vitals.recipesMissingNutritionCount ?? null,
    activeParcelsCount,
    paymentMatchStats,
    activeTotal: totalsRow?.activeTotal ?? 0,
    activeItems: shaped.activeItems,
    activeItemRunIds: shaped.activeItemRunIds,
    activeMailImportKeys: [...activeMailImportKeySet],
    slotHoldersById: shaped.slotHoldersById,
    recentEvents: shaped.recentEvents,
    browserFailedEvents: shaped.browserFailedEvents,
    latestProductBrowserSuccessAt,
    stuckRunItems: shaped.stuckRunItems,
    stuckRunsTotal: totalsRow?.stuckTotal ?? 0,
    otherMemberStuckWork: Boolean(totalsRow?.other),
    chrome: {
      connectedBrowsers: chromeGrantRow?.connectedBrowsers ?? 0,
      activeGrants: chromeGrantRow?.activeGrants ?? 0,
      lastSeenAt: chromeGrantRow?.lastSeenAt ?? null,
      unattendedEnabledMembers,
    },
    openQuestions,
    itemizationAccountRows,
    productAccountRows,
    mailAccountRows,
    runsByHour,
  };
}
