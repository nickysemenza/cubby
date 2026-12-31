import {
  BACKGROUND_ACCOUNT_LIMIT_MAX,
  type ActiveWorkRun,
  type BackgroundRecentEvent,
  type CoordinatorSlotHolder,
  type RunsByHourBucket,
  type StuckWorkItem,
} from "@cubby/schemas/background-overview";
import type { ActorContext } from "@cubby/schemas/context";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import {
  parseShortcodeFor,
  type LedgerPartyId,
} from "@cubby/schemas/identifiers";
import {
  AGENT_AUTHORIZATION_REQUIRED,
  AGENT_AUTHORIZATION_WAIT,
} from "@cubby/schemas/import-run-agent";
import { mailboxClassification } from "@cubby/schemas/mailbox-research";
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
  IMPORT_ORDER_EMAIL_LINKED_SQL,
  importOrderEmailLiveAccountJoinsSql,
  importOrderEmailMatchedVendorsSql,
  importOrderEmailUnlinkedRelatedSql,
  importOrderVendorSendersSql,
  UNLINKED_EMAIL_STATES,
} from "~/domains/email/server/repo/import-order-email-sql";
import {
  countOpenNeedsYouQuestions,
  openNeedsYouInScope,
} from "~/domains/needs-you/server/repo/needs-you";
import {
  loadMailImportBucketContext,
  mailEmailImportBucketSql,
  readyOrderMailJoin,
  type MailImportBucketContext,
} from "~/domains/purchase-import/server/repo/mail-import-run";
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
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  isoTimestampSql,
  textArrayParam,
  uuidArrayParam,
} from "~/server/db/helpers/query";
import { senderAddressSql } from "~/server/db/helpers/sender-address";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  email as emailTable,
  ledgerParty,
  needsYouQuestion,
  run as runTable,
} from "~/server/db/retained-tables";
import { isDirectMember } from "~/server/lib/member-actor";
import { COORDINATOR_SLOT_POOL } from "~/server/machinery/cron-gate/client";
import type { CronGateStatus } from "~/server/machinery/cron-gate/rpc";
import { createLogger } from "~/server/observability/log";
import {
  readWithNightSnapshot,
  type ScheduleRefresh,
} from "~/server/observability/snapshot-cache";

import {
  goalProgressPointSchema,
  readGoalProgressHistory,
} from "./goal-progress-day";
import {
  checkedItemizationPurchasesCteSql,
  describeOverviewRun,
  mailboxSearchesSchema,
  OVERVIEW_RUN_PHRASE_COLUMNS_SQL,
  OVERVIEW_RUN_PHRASE_JOINS_SQL,
  productCompletenessCtesSql,
  readMailboxSearches,
  safeAccountCode,
  safePartyCode,
  safeRunCode,
  safeVendorCode,
  type OverviewRunPhraseRow,
} from "./overview-shared";
import { readPaymentMatchSummary } from "./purchases";

export { mailboxSearchesSchema, readMailboxSearches };

const log = createLogger("background-overview");

export const DEFAULT_ACCOUNT_LIMIT = 10;
const ACTIVE_RUN_LIMIT = 30;
const RECENT_RUN_LIMIT = 20;
const RECENT_FAILED_CHROME_LIMIT = 15;
const STUCK_ITEM_LIMIT = 25;
const RECENT_WINDOW_DAYS = 14;
const HOUR_MS = 60 * 60 * 1000;
const checkState = entityQualityCheckState.enum;

const UUID_RE = /^[0-9a-f-]{36}$/iu;
const UUID_SQL_PATTERN =
  "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

type SnapshotPortResult<T> = {
  data: T | null;
  computedAt: string | null;
  stale?: boolean;
};

/** Household-wide saved slow count snapshot keys (`readWithNightSnapshot`). */
export const MAIL_ACCOUNTS_SNAPSHOT_KEY = "background-overview:mail-accounts";
export const PAYMENT_MATCH_SNAPSHOT_KEY = "background-overview:payment-match";
export const ACTIVE_PARCELS_SNAPSHOT_KEY = "background-overview:active-parcels";
export const ITEMIZATION_ACCOUNTS_SNAPSHOT_KEY =
  "background-overview:itemization-accounts";

/** Failed Chrome reads are private to a member, so this saved copy is too. */
export const productAccountsSnapshotKey = (
  viewerUserId: string,
  direct: boolean,
  viewerPartyId: LedgerPartyId | null,
) =>
  `background-overview:product-accounts:${viewerUserId}:${direct ? (viewerPartyId ?? "direct") : "shared"}`;

export type BackgroundOverviewPorts = {
  readSources: (
    scheduleRefresh?: ScheduleRefresh,
  ) => Promise<SnapshotPortResult<NonNullable<SourcesOverview["data"]>>>;
  readQuality: (
    scheduleRefresh?: ScheduleRefresh,
  ) => Promise<SnapshotPortResult<NonNullable<QualityOverview["data"]>>>;
  readPulse: (
    scheduleRefresh?: ScheduleRefresh,
  ) => Promise<
    SnapshotPortResult<
      NonNullable<HouseholdPulse["data"]> & { runsByHour?: number[] }
    >
  >;
  readMailSearches: (
    scheduleRefresh?: ScheduleRefresh,
  ) => Promise<SnapshotPortResult<z.infer<typeof mailboxSearchesSchema>>>;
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
    return { data: null, computedAt: null, stale: false };
  }
}

async function readSavedCount<T>(
  name: string,
  key: string,
  schema: z.ZodType<T>,
  compute: () => Promise<T>,
  forceRefresh: boolean,
  db: Database,
  scheduleRefresh?: ScheduleRefresh,
): Promise<SnapshotPortResult<T>> {
  try {
    const snap = await readWithNightSnapshot(
      key,
      schema,
      compute,
      forceRefresh,
      true,
      db,
      { nightForceRefresh: false, scheduleRefresh, keepLastGood: true },
    );
    return {
      data: snap.data,
      computedAt: snap.meta.computedAt,
      stale: Boolean("stale" in snap.meta && snap.meta.stale),
    };
  } catch (error) {
    log.warn("Overview input unavailable", { input: name, error });
    return { data: null, computedAt: null, stale: false };
  }
}

const n = z.number().int().nonnegative();
const str = z.string();
const strNull = z.string().nullable();
const overlapSchema = z.object({
  inSeveralRows: n,
  extraRowCount: n,
  inNoRow: n,
});
export type SnapshotOverlap = z.infer<typeof overlapSchema>;

const goalTotalsSchema = z.object({
  done: n,
  total: n,
  open: n,
});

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

const itemizationAccountBucketSchema = accountBucketSchema.extend({
  latestRepairFailed: z.boolean().optional(),
});
type ItemizationAccountBucketRow = z.infer<
  typeof itemizationAccountBucketSchema
>;

const mailAccountBucketSchema = accountBucketSchema.extend({
  waiting: n.optional(),
  triedNoOrder: n.optional(),
  failed: n.optional(),
  notImportable: n.optional(),
  lastImportAt: strNull.optional(),
});
export type MailAccountBucketRow = z.infer<typeof mailAccountBucketSchema>;

const mailMemberSummarySchema = z.object({
  linked: n.optional(),
  waiting: n,
  triedNoOrder: n,
  failed: n,
  notImportable: n,
  oldestWaitingAt: strNull.optional().default(null),
  overlap: overlapSchema,
});
type MailMemberSummary = z.infer<typeof mailMemberSummarySchema>;

const mailHouseholdSummarySchema = z.object({
  linked: n,
  waiting: n,
  triedNoOrder: n,
  failed: n,
  notImportable: n,
  oldestWaitingAt: strNull,
});
type MailHouseholdSummary = z.infer<typeof mailHouseholdSummarySchema>;

const paymentMerchantRowSchema = z.object({
  merchant: strNull,
  vendorShortcode: strNull,
  vendorName: strNull,
  memberShortcode: strNull,
  charges: n,
  totalCents: n,
});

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

const itemizationAccountsSnapshotSchema = z.object({
  rows: z.array(itemizationAccountBucketSchema),
  overlap: overlapSchema,
  totals: goalTotalsSchema,
});

const productAccountsSnapshotSchema = z.object({
  rows: z.array(accountBucketSchema),
  overlap: overlapSchema,
  totals: goalTotalsSchema,
  failedByAccount: z.record(str, n).nullable(),
});

const mailAccountsSnapshotSchema = z.object({
  mailAccountRows: z.array(mailAccountBucketSchema),
  mailMemberSummary: z.record(str, mailMemberSummarySchema),
  mailSummary: mailHouseholdSummarySchema,
});

const paymentMatchSnapshotSchema = z.object({
  stats: z.object({
    totalPurchaseCharges: n,
    matchedPurchaseCharges: n,
    unmatchedPurchaseCharges: n,
  }),
  merchants: z.array(paymentMerchantRowSchema),
  merchantsTotal: n,
});

const activeParcelsSnapshotSchema = z.object({
  count: n,
});

function sliceMailAccountsPerMember(
  rows: readonly MailAccountBucketRow[],
  limit: number,
): MailAccountBucketRow[] {
  if (limit >= BACKGROUND_ACCOUNT_LIMIT_MAX) return [...rows];
  const counts = new Map<string, number>();
  const sliced: MailAccountBucketRow[] = [];
  for (const row of rows) {
    const seen = counts.get(row.memberShortcode) ?? 0;
    if (seen >= limit) continue;
    counts.set(row.memberShortcode, seen + 1);
    sliced.push(row);
  }
  return sliced;
}

/** Retained viewer-scoped snapshot stored in DO for live night reprojection. */
export const backgroundOverviewSnapshotSchema = z.object({
  directMember: z.boolean(),
  viewerPartyShortcode: strNull.optional().default(null),
  accountLimit: z
    .number()
    .int()
    .positive()
    .optional()
    .default(BACKGROUND_ACCOUNT_LIMIT_MAX),
  historyEnabledAt: strNull,
  inputComputedAt: z.object({
    sources: strNull,
    quality: strNull,
    pulse: strNull,
    mailSearches: strNull,
    mailAccounts: strNull.optional(),
    itemizationAccounts: strNull.optional(),
    productAccounts: strNull.optional(),
    paymentMatch: strNull.optional(),
    activeParcels: strNull.optional(),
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
  paymentMerchantRows: z
    .array(paymentMerchantRowSchema)
    .nullable()
    .optional()
    .default(null),
  paymentMerchantsTotal: n.nullable().optional().default(null),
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
  itemizationAccountRows: z.array(itemizationAccountBucketSchema),
  itemizationOverlap: overlapSchema.nullable().optional().default(null),
  /** Omitted in older retained snapshots (falls back to quality scorecard); explicit null means the live read failed. */
  itemizationTotals: goalTotalsSchema.nullable().optional(),
  productAccountRows: z.array(accountBucketSchema),
  productOverlap: overlapSchema.nullable().optional().default(null),
  /** Omitted in older retained snapshots (falls back to quality scorecard); explicit null means the live read failed. */
  productTotals: goalTotalsSchema.nullable().optional(),
  productFailedByAccount: z.record(str, n).nullable().optional().default(null),
  mailAccountRows: z.array(mailAccountBucketSchema),
  mailMemberSummary: z
    .record(str, mailMemberSummarySchema)
    .optional()
    .default({}),
  mailSummary: mailHouseholdSummarySchema.nullable().optional().default(null),
  goalProgressHistory: z
    .record(str, z.array(goalProgressPointSchema))
    .optional()
    .default({}),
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

type UnlinkedMailQueryRow = {
  rowKind: "account" | "member";
  vendorAccountShortcode: string | null;
  vendorShortcode: string | null;
  vendorName: string | null;
  memberShortcode: string;
  memberName: string | null;
  linked: number;
  waiting: number;
  triedNoOrder: number;
  failed: number;
  notImportable: number;
  openCount: number;
  countsShared: boolean;
  totalAccounts: number;
  lastImportAt: string | null;
  oldestWaitingAt: string | null;
  inSeveralRows: number;
  extraRowCount: number;
  inNoRow: number;
};

/**
 * Bounded unlinked-email-by-account SQL (hits `Email_linkState_receivedAt_live_idx`,
 * never runs per-email bucket history checks on linked emails). Covers every
 * live, related Email for a live member using one linked/unlinked partition:
 * - Linked count per member (`done`) uses `IMPORT_ORDER_EMAIL_LINKED_SQL`.
 * - Every unlinked Email (including finished statuses `completed`, `excluded`,
 *   `deleted`) is classified into four disjoint, complete buckets (`waiting`,
 *   `failed`, `triedNoOrder`, `notImportable`) via `mailEmailImportBucketSql`,
 *   with `oldestWaitingAt = min(receivedAt)` over the final `waiting` bucket,
 *   per-member distinct totals, exact overlap (`inSeveralRows`,
 *   `extraRowCount`, `inNoRow`) before truncation, and `lastImportAt` on the
 *   retained account rows.
 */
export function buildUnlinkedMailAccountsSql(
  accountLimit: number,
  bucketContext: MailImportBucketContext = {
    importerRevision: "",
    importerAttemptedEmailIds: [],
    enabledMailboxKeys: [],
    verifiedSenderEmailIds: [],
    verifiedStandingPurchaserEmailIds: [],
    verifiedPurchaseEvidenceEmailIds: [],
  },
) {
  const bucketExpr = mailEmailImportBucketSql(bucketContext);
  return sql`
    WITH vendor_senders AS (
      ${importOrderVendorSendersSql()}
    ),
    shared_vendors AS (
      SELECT DISTINCT vs."vendorId" FROM vendor_senders vs
      JOIN (SELECT sender FROM vendor_senders GROUP BY sender HAVING count(DISTINCT "vendorId") > 1) ss ON ss.sender = vs.sender
    ),
    linked_by_member AS (
      SELECT lp.shortcode AS "memberShortcode", count(*)::int AS linked
      FROM "Email"
      JOIN "LedgerParty" lp ON lp.id = "Email"."ledgerPartyId" AND ${notDeleted("lp")}
      WHERE ${notDeleted(emailTable)}
        AND ${IMPORT_ORDER_EMAIL_LINKED_SQL}
        AND "Email".classification = ${mailboxClassification.enum.related}
      GROUP BY lp.shortcode
    ),
    unlinked_related AS MATERIALIZED (
      SELECT
        "Email".id AS "emailId",
        "Email"."ledgerPartyId",
        lp.shortcode AS "memberShortcode",
        "Email"."attributedVendorId",
        "Email".sender,
        "Email"."receivedAt",
        (${bucketExpr}) AS bucket,
        CASE
          WHEN "Run".id IS NOT NULL
            AND ${notDeleted(runTable)}
            AND "Run".purpose = ${runPurpose.enum.mail_import}
            AND "Run"."endedAt" IS NOT NULL
          THEN "Run"."endedAt"
        END AS "endedMailImportAt"
      FROM "Email"
      JOIN "LedgerParty" lp ON lp.id = "Email"."ledgerPartyId" AND ${notDeleted("lp")}
      LEFT JOIN "OrderMail" ON ${readyOrderMailJoin}
      LEFT JOIN "Run" ON "Run".id = "Email"."runId"
      WHERE ${importOrderEmailUnlinkedRelatedSql("Email")}
    ),
    matched_vendors AS (
      ${importOrderEmailMatchedVendorsSql({
        sourceCte: "unlinked_related",
        vendorSendersCte: "vendor_senders",
        extraColumns: [
          sql`u."memberShortcode"`,
          sql`u.bucket`,
          sql`u."endedMailImportAt"`,
        ],
      })}
    ),
    matched_accounts AS MATERIALIZED (
      SELECT DISTINCT
        mv."emailId",
        va.id AS "vendorAccountId",
        va."vendorId",
        va."ledgerPartyId",
        va.shortcode AS "vendorAccountShortcode",
        v.shortcode AS "vendorShortcode",
        v.name AS "vendorName",
        lp.shortcode AS "memberShortcode",
        lp.name AS "memberName",
        mv.bucket,
        mv."endedMailImportAt",
        (sv."vendorId" IS NOT NULL) AS "vendorShared"
      FROM matched_vendors mv
      ${importOrderEmailLiveAccountJoinsSql("mv")}
      LEFT JOIN shared_vendors sv ON sv."vendorId" = v.id
    ),
    email_row_counts AS (
      SELECT
        u."emailId",
        u."memberShortcode",
        u.bucket,
        u."receivedAt",
        count(ma."vendorAccountId")::int AS "rowCount"
      FROM unlinked_related u
      LEFT JOIN matched_accounts ma ON ma."emailId" = u."emailId"
      GROUP BY u."emailId", u."memberShortcode", u.bucket, u."receivedAt"
    ),
    unlinked_member_summary AS (
      SELECT
        erc."memberShortcode",
        count(*) FILTER (WHERE erc.bucket = ${"waiting"})::int AS waiting,
        count(*) FILTER (WHERE erc.bucket = ${"triedNoOrder"})::int AS "triedNoOrder",
        count(*) FILTER (WHERE erc.bucket = ${"failed"})::int AS failed,
        count(*) FILTER (WHERE erc.bucket = ${"notImportable"})::int AS "notImportable",
        count(*)::int AS "openCount",
        min(erc."receivedAt") FILTER (WHERE erc.bucket = ${"waiting"}) AS "oldestWaitingAtRaw",
        count(*) FILTER (WHERE erc."rowCount" > 1)::int AS "inSeveralRows",
        coalesce(sum(greatest(erc."rowCount" - 1, 0)), 0)::int AS "extraRowCount",
        count(*) FILTER (WHERE erc."rowCount" = 0)::int AS "inNoRow"
      FROM email_row_counts erc
      GROUP BY erc."memberShortcode"
    ),
    member_summary AS (
      SELECT
        coalesce(lm."memberShortcode", ums."memberShortcode") AS "memberShortcode",
        coalesce(lm.linked, 0)::int AS linked,
        coalesce(ums.waiting, 0)::int AS waiting,
        coalesce(ums."triedNoOrder", 0)::int AS "triedNoOrder",
        coalesce(ums.failed, 0)::int AS failed,
        coalesce(ums."notImportable", 0)::int AS "notImportable",
        coalesce(ums."openCount", 0)::int AS "openCount",
        ums."oldestWaitingAtRaw",
        coalesce(ums."inSeveralRows", 0)::int AS "inSeveralRows",
        coalesce(ums."extraRowCount", 0)::int AS "extraRowCount",
        coalesce(ums."inNoRow", 0)::int AS "inNoRow"
      FROM linked_by_member lm
      FULL OUTER JOIN unlinked_member_summary ums ON ums."memberShortcode" = lm."memberShortcode"
    ),
    per_account AS (
      SELECT
        ma."vendorAccountId",
        ma."vendorId",
        ma."ledgerPartyId",
        ma."vendorAccountShortcode",
        ma."vendorShortcode",
        ma."vendorName",
        ma."memberShortcode",
        ma."memberName",
        count(*) FILTER (WHERE ma.bucket = ${"waiting"})::int AS waiting,
        count(*) FILTER (WHERE ma.bucket = ${"triedNoOrder"})::int AS "triedNoOrder",
        count(*) FILTER (WHERE ma.bucket = ${"failed"})::int AS failed,
        count(*) FILTER (WHERE ma.bucket = ${"notImportable"})::int AS "notImportable",
        count(*)::int AS "openCount",
        (bool_or(ma."vendorShared") OR bool_or(erc."rowCount" > 1)) AS "countsShared",
        max(ma."endedMailImportAt") AS "unlinkedLastImportAt"
      FROM matched_accounts ma
      JOIN email_row_counts erc ON erc."emailId" = ma."emailId"
      GROUP BY ma."vendorAccountId", ma."vendorId", ma."ledgerPartyId",
        ma."vendorAccountShortcode", ma."vendorShortcode", ma."vendorName",
        ma."memberShortcode", ma."memberName"
    ),
    ranked AS (
      SELECT *,
        row_number() OVER (
          PARTITION BY "memberShortcode"
          ORDER BY waiting DESC, "triedNoOrder" DESC, failed DESC, "notImportable" DESC, "vendorName" ASC, "vendorAccountShortcode" ASC
        ) AS rn,
        count(*) OVER (PARTITION BY "memberShortcode")::int AS "totalAccounts"
      FROM per_account
    ),
    top_accounts AS (
      SELECT r.*,
        greatest(
          r."unlinkedLastImportAt",
          (
            SELECT max(rn."endedAt") FROM "Run" rn
            WHERE ${notDeleted("rn")}
              AND rn.purpose = ${runPurpose.enum.mail_import}
              AND rn."endedAt" IS NOT NULL
              AND rn."ledgerPartyId" = r."ledgerPartyId"
              AND (rn."vendorAccountId" = r."vendorAccountId" OR rn."vendorId" = r."vendorId")
          ),
          (
            SELECT max(rn."endedAt")
            FROM "Email" em
            JOIN "Run" rn ON rn.id = em."runId"
            WHERE ${notDeleted("em")}
              AND em."attributedVendorId" = r."vendorId"
              AND em."ledgerPartyId" = r."ledgerPartyId"
              AND em."runId" IS NOT NULL
              AND ${notDeleted("rn")}
              AND rn.purpose = ${runPurpose.enum.mail_import}
              AND rn."endedAt" IS NOT NULL
          )
        ) AS "lastImportAtRaw"
      FROM ranked r
      WHERE r.rn <= ${accountLimit}
    )
    SELECT
      ${"account"}::text AS "rowKind",
      "vendorAccountShortcode",
      "vendorShortcode",
      "vendorName",
      "memberShortcode",
      "memberName",
      0::int AS linked,
      waiting,
      "triedNoOrder",
      failed,
      "notImportable",
      "openCount",
      "countsShared",
      "totalAccounts",
      ${isoTimestampSql(sql`"lastImportAtRaw"`)} AS "lastImportAt",
      NULL::text AS "oldestWaitingAt",
      0::int AS "inSeveralRows",
      0::int AS "extraRowCount",
      0::int AS "inNoRow"
    FROM top_accounts
    UNION ALL
    SELECT
      ${"member"}::text AS "rowKind",
      NULL::text AS "vendorAccountShortcode",
      NULL::text AS "vendorShortcode",
      NULL::text AS "vendorName",
      ms."memberShortcode",
      NULL::text AS "memberName",
      ms.linked,
      ms.waiting,
      ms."triedNoOrder",
      ms.failed,
      ms."notImportable",
      ms."openCount",
      false AS "countsShared",
      0::int AS "totalAccounts",
      NULL::text AS "lastImportAt",
      ${isoTimestampSql(sql`ms."oldestWaitingAtRaw"`)} AS "oldestWaitingAt",
      ms."inSeveralRows",
      ms."extraRowCount",
      ms."inNoRow"
    FROM member_summary ms
    ORDER BY "rowKind" ASC, "memberShortcode" ASC, waiting DESC, "triedNoOrder" DESC, failed DESC, "notImportable" DESC, "vendorName" ASC NULLS LAST, "vendorAccountShortcode" ASC NULLS LAST`;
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

/**
 * Live `itemize_purchases` household totals, overlap, and per-account rows
 * (plus each returned account's latest finished visible repair status via
 * `Run_vendorAccount_started_idx`) from one consistent read.
 */
export function buildItemizationAccountsSql(accountLimit: number) {
  return sql`
    WITH live_accounts AS (
      SELECT va.id, va.shortcode AS "vendorAccountShortcode",
        v.shortcode AS "vendorShortcode", v.name AS "vendorName",
        lp.shortcode AS "memberShortcode", lp.name AS "memberName"
      FROM "VendorAccount" va
      JOIN "Vendor" v ON v.id = va."vendorId" AND ${notDeleted("v")}
      JOIN "LedgerParty" lp ON lp.id = va."ledgerPartyId" AND ${notDeleted("lp")}
      WHERE ${notDeleted("va")}
    ),
    checked_purchases AS MATERIALIZED (
      ${checkedItemizationPurchasesCteSql()}
    ),
    totals AS (
      SELECT
        count(*)::int AS total,
        count(*) FILTER (WHERE state = ${checkState.gap})::int AS open
      FROM checked_purchases
    ),
    per_account AS (
      SELECT la.id AS "vendorAccountId",
        la."vendorAccountShortcode", la."vendorShortcode",
        la."vendorName", la."memberShortcode", la."memberName",
        count(*)::int AS total,
        count(*) FILTER (WHERE cp.state = ${checkState.gap})::int AS "openCount"
      FROM checked_purchases cp
      JOIN live_accounts la ON la.id = cp."vendorAccountId"
      GROUP BY la.id, la."vendorAccountShortcode", la."vendorShortcode", la."vendorName", la."memberShortcode", la."memberName"
      HAVING count(*) FILTER (WHERE cp.state = ${checkState.gap}) > 0
    ),
    ordered AS (
      SELECT "vendorAccountId", "vendorAccountShortcode", "vendorShortcode", "vendorName", "memberShortcode", "memberName",
        greatest(0, total - "openCount")::int AS done, total, "openCount",
        false AS "countsShared",
        count(*) OVER ()::int AS "totalAccounts",
        row_number() OVER (ORDER BY "openCount" DESC, "vendorName" ASC, "vendorAccountShortcode" ASC) AS rn
      FROM per_account
    )
    SELECT
      coalesce((
        SELECT jsonb_agg(
          jsonb_build_object(
            'vendorAccountShortcode', o."vendorAccountShortcode",
            'vendorShortcode', o."vendorShortcode",
            'vendorName', o."vendorName",
            'memberShortcode', o."memberShortcode",
            'memberName', o."memberName",
            'done', o.done,
            'total', o.total,
            'openCount', o."openCount",
            'countsShared', o."countsShared",
            'totalAccounts', o."totalAccounts"
          )
          ORDER BY o.rn
        )
        FROM ordered o WHERE o.rn <= ${accountLimit}
      ), '[]'::jsonb) AS rows,
      greatest(0, totals.total - totals.open)::int AS done,
      totals.total,
      totals.open,
      (
        SELECT count(*)::int
        FROM checked_purchases cp
        LEFT JOIN live_accounts la ON la.id = cp."vendorAccountId"
        WHERE cp.state = ${checkState.gap} AND la.id IS NULL
      ) AS "inNoRow"
    FROM totals`;
}

/**
 * Live `research_products` household totals, overlap, per-account rows, and
 * (for direct member owners) distinct incomplete products per account whose
 * latest finished product `BrowserAgentCommand` failed, from one consistent read.
 */
export function buildProductAccountsSql(
  accountLimit: number,
  viewerScope: { userId: string; partyId: LedgerPartyId } | null,
) {
  const failedCteSql = viewerScope
    ? sql`,
      product_cmds AS MATERIALIZED (
        SELECT
          (r.input->>'productId')::uuid AS "productId",
          r."vendorAccountId",
          r."vendorId",
          cmd.status,
          coalesce(cmd."completedAt", cmd."updatedAt", cmd."createdAt") AS at,
          cmd.id AS "commandId"
        FROM "BrowserAgentCommand" cmd
        JOIN "Run" r ON r.id = cmd."runId" AND ${notDeleted("r")}
        WHERE cmd."ledgerPartyId" = ${viewerScope.partyId}::uuid
          AND r."actorUserId" = ${viewerScope.userId}
          AND r."ledgerPartyId" = ${viewerScope.partyId}::uuid
          AND ${workRunVisibleTo(sql`r`, viewerScope.userId)}
          AND (
            r.purpose = ${runPurpose.enum.product_enrichment}
            OR (r.purpose = ${runPurpose.enum.purchase_repair} AND r.input->>'targetKind' = ${"product"})
          )
          AND r.input->>'productId' ~* ${UUID_SQL_PATTERN}
          AND (
            cmd.status = ${"failed"}
            OR (
              cmd.status = ${"completed"}
              AND cmd.observation IS NOT NULL
              AND cmd.observation->'challenge'->>'detected' = 'false'
              AND cmd.observation->'incomplete' IS NULL
            )
          )
      ),
      latest_product_cmd AS (
        SELECT DISTINCT ON (ap."vendorAccountId", ap."productId")
          ap."vendorAccountId",
          ap."productId",
          pc.status
        FROM product_cmds pc
        JOIN incomplete_products ip ON ip."productId" = pc."productId"
        JOIN account_products ap ON ap."productId" = pc."productId"
        WHERE pc."vendorAccountId" = ap."vendorAccountId"
          OR (
            pc."vendorAccountId" IS NULL
            AND (pc."vendorId" IS NULL OR pc."vendorId" = ap."vendorId")
          )
        ORDER BY
          ap."vendorAccountId",
          ap."productId",
          pc.at DESC,
          pc."commandId" DESC
      ),
      failed_by_account AS (
        SELECT la."vendorAccountShortcode", count(*)::int AS failed
        FROM latest_product_cmd lpc
        JOIN live_accounts la ON la.id = lpc."vendorAccountId"
        WHERE lpc.status = ${"failed"}
        GROUP BY la."vendorAccountShortcode"
      )`
    : sql``;
  const failedSelectSql = viewerScope
    ? sql`coalesce((SELECT jsonb_object_agg("vendorAccountShortcode", failed) FROM failed_by_account), '{}'::jsonb)`
    : sql`NULL::jsonb`;
  return sql`
    WITH live_accounts AS (
      SELECT va.id, va."vendorId", va.shortcode AS "vendorAccountShortcode",
        v.shortcode AS "vendorShortcode", v.name AS "vendorName",
        lp.shortcode AS "memberShortcode", lp.name AS "memberName"
      FROM "VendorAccount" va
      JOIN "Vendor" v ON v.id = va."vendorId" AND ${notDeleted("v")}
      JOIN "LedgerParty" lp ON lp.id = va."ledgerPartyId" AND ${notDeleted("lp")}
      WHERE ${notDeleted("va")}
    ),
    account_products AS MATERIALIZED (
      SELECT DISTINCT la.id AS "vendorAccountId", la."vendorId", e."productId"
      FROM "Expense" e
      JOIN "Purchase" p ON p.id = e."purchaseId" AND ${notDeleted("p")}
      JOIN live_accounts la ON la.id = p."vendorAccountId"
      JOIN "Product" pr ON pr.id = e."productId" AND ${notDeleted("pr")}
      WHERE ${notDeleted("e")} AND e."productId" IS NOT NULL
    ),
    shared_products AS MATERIALIZED (
      SELECT "productId" FROM account_products GROUP BY "productId" HAVING count(DISTINCT "vendorAccountId") > 1
    ),
    ${productCompletenessCtesSql()},
    totals AS (
      SELECT
        count(*)::int AS total,
        count(*) FILTER (WHERE is_complete)::int AS done,
        count(*) FILTER (WHERE NOT is_complete)::int AS open
      FROM all_products
    ),
    incomplete_products AS MATERIALIZED (
      SELECT "productId" FROM all_products WHERE NOT is_complete
    ),
    incomplete_overlap AS (
      SELECT
        count(*) FILTER (WHERE c."rowCount" > 1)::int AS "inSeveralRows",
        coalesce(sum(greatest(c."rowCount" - 1, 0)), 0)::int AS "extraRowCount",
        count(*) FILTER (WHERE c."rowCount" = 0)::int AS "inNoRow"
      FROM (
        SELECT ip."productId", count(ap."vendorAccountId")::int AS "rowCount"
        FROM incomplete_products ip
        LEFT JOIN account_products ap ON ap."productId" = ip."productId"
        GROUP BY ip."productId"
      ) c
    ),
    per_account AS (
      SELECT la."vendorAccountShortcode", la."vendorShortcode",
        la."vendorName", la."memberShortcode", la."memberName",
        count(ap."productId")::int AS total,
        count(ap."productId") FILTER (WHERE ip."productId" IS NULL)::int AS done,
        count(ap."productId") FILTER (WHERE ip."productId" IS NOT NULL)::int AS "openCount",
        bool_or(sp."productId" IS NOT NULL) AS "countsShared"
      FROM account_products ap
      JOIN live_accounts la ON la.id = ap."vendorAccountId"
      LEFT JOIN incomplete_products ip ON ip."productId" = ap."productId"
      LEFT JOIN shared_products sp ON sp."productId" = ap."productId"
      GROUP BY la.id, la."vendorAccountShortcode", la."vendorShortcode", la."vendorName", la."memberShortcode", la."memberName"
      HAVING count(ap."productId") FILTER (WHERE ip."productId" IS NOT NULL) > 0
    ),
    ordered AS (
      SELECT "vendorAccountShortcode", "vendorShortcode", "vendorName", "memberShortcode", "memberName",
        done, total, "openCount", coalesce("countsShared", false) AS "countsShared",
        count(*) OVER ()::int AS "totalAccounts",
        row_number() OVER (ORDER BY "openCount" DESC, "vendorName" ASC, "vendorAccountShortcode" ASC) AS rn
      FROM per_account
    )${failedCteSql}
    SELECT
      coalesce((
        SELECT jsonb_agg(
          jsonb_build_object(
            'vendorAccountShortcode', o."vendorAccountShortcode",
            'vendorShortcode', o."vendorShortcode",
            'vendorName', o."vendorName",
            'memberShortcode', o."memberShortcode",
            'memberName', o."memberName",
            'done', o.done,
            'total', o.total,
            'openCount', o."openCount",
            'countsShared', o."countsShared",
            'totalAccounts', o."totalAccounts"
          )
          ORDER BY o.rn
        )
        FROM ordered o WHERE o.rn <= ${accountLimit}
      ), '[]'::jsonb) AS rows,
      totals.done,
      totals.total,
      totals.open,
      io."inSeveralRows",
      io."extraRowCount",
      io."inNoRow",
      ${failedSelectSql} AS "failedByAccount"
    FROM totals, incomplete_overlap io`;
}

/** Accounts whose latest finished order repair visible to the viewer failed. */
function buildFailedRepairAccountsSql(
  vendorAccountShortcodes: readonly string[],
  viewerUserId: string,
) {
  return sql`
    SELECT va.shortcode
    FROM "VendorAccount" va
    CROSS JOIN LATERAL (
      SELECT r.status
      FROM "Run" r
      WHERE r."vendorAccountId" = va.id
        AND ${notDeleted("r")}
        AND r."retiredAt" IS NULL
        AND ${workRunVisibleTo(sql`r`, viewerUserId)}
        AND r.purpose = ${runPurpose.enum.purchase_repair}
        AND coalesce(r.input->>'targetKind', '') <> ${"product"}
        AND coalesce(r.input->>'kind', '') NOT IN (${"included_product_research"}, ${"product_research"})
        AND r.status IN (
          ${runStatus.enum.completed},
          ${runStatus.enum.failed},
          ${runStatus.enum.dispatch_failed}
        )
      ORDER BY r."startedAt" DESC, r.id DESC
      LIMIT 1
    ) latest_repair
    WHERE va.shortcode = ANY(${textArrayParam([...vendorAccountShortcodes])})
      AND latest_repair.status IN (${runStatus.enum.failed}, ${runStatus.enum.dispatch_failed})`;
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

async function computeActiveParcelsCount(
  db: Database,
  now: Date,
): Promise<{ count: number }> {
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
  return { count: rows[0]?.count ?? 0 };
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
    const [counts, [clusterRow]] = await settleAll([
      countOpenNeedsYouQuestions(db, scopeParty, null, directScope),
      repositoryQueries(db)
        .select({
          clusterCount: sql<number>`count(DISTINCT ${needsYouQuestion.clusterKey})::int`,
        })
        .from(needsYouQuestion)
        .where(
          openNeedsYouInScope({
            memberPartyId: scopeParty,
            directMember: directScope,
          }),
        ),
    ]);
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
  gate: CronGateStatus | null | Promise<CronGateStatus | null>,
  accountLimit: number,
  now: Date,
  options?: {
    readonly forceRefresh?: boolean;
    readonly onStaleInput?: () => void;
    readonly scheduleRefresh?: ScheduleRefresh;
  },
): Promise<BackgroundOverviewSnapshot> {
  const q = repositoryQueries(db);
  const direct = isDirectMember(viewer);
  const forceRefresh = options?.forceRefresh ?? false;
  const scheduleRefresh = options?.scheduleRefresh;
  const recentCutoff = new Date(
    now.getTime() - RECENT_WINDOW_DAYS * 86_400_000,
  ).toISOString();

  const limiter = createConcurrencyLimiter(OVERVIEW_READ_CONCURRENCY);
  const { signal } = new AbortController();
  const read = <T>(work: () => Promise<T>) => limiter.run(work, signal);

  const loadRuns = async (resolvedGate: CronGateStatus | null) => {
    const coordinatorHolderIds = (
      resolvedGate?.activeSlotHolders?.[COORDINATOR_SLOT_POOL] ?? []
    ).filter((id) => UUID_RE.test(id));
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
        mailImports: number;
        mailImportsByMember: Record<string, number>;
      }>(sql`
        WITH active_mail AS (
          SELECT lp.shortcode, count(*)::int AS runs
          FROM "Run" r LEFT JOIN "LedgerParty" lp ON lp.id = r."ledgerPartyId"
          WHERE ${notDeleted("r")} AND r."retiredAt" IS NULL
            AND r.status = ${runStatus.enum.running} AND r.purpose = ${runPurpose.enum.mail_import}
          GROUP BY lp.shortcode
        )
        SELECT
          coalesce((SELECT sum(runs) FROM active_mail), 0)::int AS "mailImports",
          coalesce((SELECT jsonb_object_agg(shortcode, runs) FROM active_mail WHERE shortcode IS NOT NULL), '{}'::jsonb) AS "mailImportsByMember",
          EXISTS (SELECT 1 FROM "Run" r WHERE ${notDeleted("r")} AND ${stuckRunWhere(now)} AND NOT (${workRunVisibleTo(sql`r`, viewer.userId)})) AS other,
          (SELECT count(*)::int FROM "Run" r WHERE ${notDeleted("r")} AND r."retiredAt" IS NULL AND r.status = ${runStatus.enum.running} AND ${workRunVisibleTo(sql`r`, viewer.userId)}) AS "activeTotal",
          (SELECT count(*)::int FROM "Run" r WHERE ${notDeleted("r")} AND ${stuckRunWhere(now)} AND ${workRunVisibleTo(sql`r`, viewer.userId)}) AS "stuckTotal"`)
    ).rows[0];
    return totalsRow;
  };

  const loadBrowserReads = async (
    viewerParty: { id: LedgerPartyId; shortcode: string } | null,
  ) => {
    let failedBrowserReads: FailedBrowserReadRow[] = [];
    let latestProductBrowserSuccessAt: string | null = null;
    if (direct && viewerParty) {
      const failedRes = await q.execute<FailedBrowserReadRow>(sql`
        SELECT cmd.id::text AS "commandId", cmd."expectedHost", cmd."errorCode", cmd."errorMessage",
          ${isoTimestampSql(sql`coalesce(cmd."completedAt", cmd."updatedAt", cmd."createdAt")`)} AS at,
          CASE WHEN cmd."completedAt" IS NOT NULL THEN greatest(0, round(extract(epoch FROM cmd."completedAt" - cmd."createdAt") * 1000))::int END AS "durationMs",
          r.shortcode AS "runShortcode", r."vendorAccountId"::text AS "vendorAccountId", ${OVERVIEW_RUN_PHRASE_COLUMNS_SQL}
        FROM "BrowserAgentCommand" cmd
        JOIN "Run" r ON r.id = cmd."runId" AND ${notDeleted("r")} ${OVERVIEW_RUN_PHRASE_JOINS_SQL}
        WHERE cmd."ledgerPartyId" = ${viewerParty.id}::uuid AND cmd.status = ${"failed"} AND cmd."expiresAt" >= ${recentCutoff}::timestamp
          AND r."actorUserId" = ${viewer.userId} AND r."ledgerPartyId" = ${viewerParty.id}::uuid AND ${workRunVisibleTo(sql`r`, viewer.userId)}
        ORDER BY coalesce(cmd."completedAt", cmd."updatedAt", cmd."createdAt") DESC, cmd.id DESC LIMIT ${RECENT_FAILED_CHROME_LIMIT}`);
      failedBrowserReads = failedRes.rows;
      latestProductBrowserSuccessAt =
        await loadLatestMatchingProductBrowserSuccessAt(
          db,
          viewer,
          viewerParty.id,
          recentCutoff,
          failedBrowserReads,
        );
    }
    return {
      failedBrowserReads,
      latestProductBrowserSuccessAt,
    };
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

  const computeItemizationAccounts = async () => {
    const res = (
      await q.execute<{
        rows: ItemizationAccountBucketRow[];
        done: number;
        total: number;
        open: number;
        inNoRow: number;
      }>(buildItemizationAccountsSql(BACKGROUND_ACCOUNT_LIMIT_MAX))
    ).rows[0];
    if (!res) {
      throw new Error("Itemization accounts query returned no row");
    }
    return {
      rows: res.rows ?? [],
      overlap: {
        inSeveralRows: 0,
        extraRowCount: 0,
        inNoRow: res.inNoRow ?? 0,
      },
      totals: {
        done: res.done ?? 0,
        total: res.total ?? 0,
        open: res.open ?? 0,
      },
    };
  };

  const computeProductAccounts = async (
    viewerParty: { id: LedgerPartyId; shortcode: string } | null,
  ) => {
    const productViewerScope =
      direct && viewerParty
        ? { userId: viewer.userId, partyId: viewerParty.id }
        : null;
    const res = (
      await q.execute<{
        rows: AccountBucketRow[];
        done: number;
        total: number;
        open: number;
        inSeveralRows: number;
        extraRowCount: number;
        inNoRow: number;
        failedByAccount: Record<string, number> | null;
      }>(
        buildProductAccountsSql(
          BACKGROUND_ACCOUNT_LIMIT_MAX,
          productViewerScope,
        ),
      )
    ).rows[0];
    if (!res) {
      throw new Error("Product accounts query returned no row");
    }
    return {
      rows: res.rows ?? [],
      overlap: {
        inSeveralRows: res.inSeveralRows ?? 0,
        extraRowCount: res.extraRowCount ?? 0,
        inNoRow: res.inNoRow ?? 0,
      },
      totals: {
        done: res.done ?? 0,
        total: res.total ?? 0,
        open: res.open ?? 0,
      },
      failedByAccount: res.failedByAccount ?? null,
    };
  };

  const computeMailAccounts = async () => {
    const bucketContext = await loadMailImportBucketContext(
      db,
      UNLINKED_EMAIL_STATES,
    );
    const rawRows = (
      await q.execute<UnlinkedMailQueryRow>(
        buildUnlinkedMailAccountsSql(
          BACKGROUND_ACCOUNT_LIMIT_MAX,
          bucketContext,
        ),
      )
    ).rows;
    const mailAccountRows: MailAccountBucketRow[] = [];
    const mailMemberSummary: Record<string, MailMemberSummary> = {};
    const mailSummary: MailHouseholdSummary = {
      linked: 0,
      waiting: 0,
      triedNoOrder: 0,
      failed: 0,
      notImportable: 0,
      oldestWaitingAt: null,
    };
    for (const row of rawRows) {
      if (row.rowKind === "member") {
        mailMemberSummary[row.memberShortcode] = {
          linked: row.linked,
          waiting: row.waiting,
          triedNoOrder: row.triedNoOrder,
          failed: row.failed,
          notImportable: row.notImportable,
          oldestWaitingAt: row.oldestWaitingAt,
          overlap: {
            inSeveralRows: row.inSeveralRows,
            extraRowCount: row.extraRowCount,
            inNoRow: row.inNoRow,
          },
        };
        mailSummary.linked += row.linked;
        mailSummary.waiting += row.waiting;
        mailSummary.triedNoOrder += row.triedNoOrder;
        mailSummary.failed += row.failed;
        mailSummary.notImportable += row.notImportable;
        if (
          row.oldestWaitingAt &&
          (!mailSummary.oldestWaitingAt ||
            Date.parse(row.oldestWaitingAt) <
              Date.parse(mailSummary.oldestWaitingAt))
        ) {
          mailSummary.oldestWaitingAt = row.oldestWaitingAt;
        }
      } else if (
        row.vendorAccountShortcode &&
        row.vendorShortcode &&
        row.vendorName &&
        row.memberName
      ) {
        mailAccountRows.push({
          vendorAccountShortcode: row.vendorAccountShortcode,
          vendorShortcode: row.vendorShortcode,
          vendorName: row.vendorName,
          memberShortcode: row.memberShortcode,
          memberName: row.memberName,
          done: 0,
          total: row.openCount,
          openCount: row.openCount,
          waiting: row.waiting,
          triedNoOrder: row.triedNoOrder,
          failed: row.failed,
          notImportable: row.notImportable,
          lastImportAt: row.lastImportAt,
          countsShared: row.countsShared,
          totalAccounts: row.totalAccounts,
        });
      }
    }
    return { mailAccountRows, mailMemberSummary, mailSummary };
  };

  const loadFailedRepairAccounts = async (
    rows: readonly ItemizationAccountBucketRow[],
  ): Promise<ReadonlySet<string>> => {
    if (rows.length === 0) return new Set();
    try {
      const failed = await q.execute<{ shortcode: string }>(
        buildFailedRepairAccountsSql(
          rows.map((row) => row.vendorAccountShortcode),
          viewer.userId,
        ),
      );
      return new Set(failed.rows.map((row) => row.shortcode));
    } catch (error) {
      log.warn("Overview input unavailable", {
        input: "latest order repairs",
        error,
      });
      return new Set();
    }
  };

  const loadGoalProgressHistorySafe = async () => {
    try {
      return await readGoalProgressHistory(db, now);
    } catch (error) {
      log.warn("Overview input unavailable", {
        input: "goal progress history",
        error,
      });
      return {};
    }
  };

  // Start independent reads immediately under one shared concurrency limiter;
  // dependent reads await only their prerequisite outside the limiter slot so
  // no artificial wave barrier delays live or saved reads.
  const viewerPartyPromise = read(async () =>
    direct ? await ports.resolveParty() : null,
  );
  const sourcesPromise = read(() =>
    readOptionalPort("sources", () => ports.readSources(scheduleRefresh)),
  );
  const qualityPromise = read(() =>
    readOptionalPort("quality", () => ports.readQuality(scheduleRefresh)),
  );
  const pulsePromise = read(() =>
    readOptionalPort("pulse", () => ports.readPulse(scheduleRefresh)),
  );
  const mailSearchesPromise = read(() =>
    readOptionalPort("mail searches", () =>
      ports.readMailSearches(scheduleRefresh),
    ),
  );
  const scheduledJobRunsPromise = read(() => loadScheduledJobRuns(db));
  const activeMembersPromise = read(async () =>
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
  );
  const mailSettingsPromise = read(() => readMailImportSettings(db));
  const runsPromise = (async () => {
    const resolvedGate = await gate;
    return read(() => loadRuns(resolvedGate));
  })();
  const itemizationAccountsPromise = read(() =>
    readSavedCount(
      "itemization accounts",
      ITEMIZATION_ACCOUNTS_SNAPSHOT_KEY,
      itemizationAccountsSnapshotSchema,
      computeItemizationAccounts,
      forceRefresh,
      db,
      scheduleRefresh,
    ),
  );
  const failedRepairAccountsPromise = (async () => {
    const saved = await itemizationAccountsPromise;
    return read(() => loadFailedRepairAccounts(saved.data?.rows ?? []));
  })();
  const productAccountsPromise = (async () => {
    const vp = await viewerPartyPromise;
    return read(() =>
      readSavedCount(
        "product accounts",
        productAccountsSnapshotKey(viewer.userId, direct, vp?.id ?? null),
        productAccountsSnapshotSchema,
        () => computeProductAccounts(vp),
        forceRefresh,
        db,
        scheduleRefresh,
      ),
    );
  })();
  const mailAccountsPromise = read(() =>
    readSavedCount(
      "mail accounts",
      MAIL_ACCOUNTS_SNAPSHOT_KEY,
      mailAccountsSnapshotSchema,
      computeMailAccounts,
      forceRefresh,
      db,
      scheduleRefresh,
    ),
  );
  const browserReadsPromise = (async () => {
    const vp = await viewerPartyPromise;
    return read(() => loadBrowserReads(vp));
  })();
  const totalsPromise = read(loadTotals);
  const shopBackfillsPromise = (async () => {
    const [members, sourcesRes] = await Promise.all([
      activeMembersPromise,
      sourcesPromise,
    ]);
    const receiptFloorByMember = new Map<string, string>();
    for (const w of sourcesRes.data?.shopTimeline.recentWindows ?? []) {
      const existing = receiptFloorByMember.get(w.ledgerPartyId);
      if (!existing || w.windowFrom < existing)
        receiptFloorByMember.set(w.ledgerPartyId, w.windowFrom);
    }
    const entries = await settleAll(
      members.map(async (member) => {
        const status = await read(() =>
          readMemberShopBackfillStatus(db, member.id),
        );
        const floor = receiptFloorByMember.get(member.shortcode) ?? null;
        if (!status && !floor) return null;
        return {
          memberShortcode: member.shortcode,
          memberName: member.name,
          oldestPlacedAt: status?.oldestPlacedAt ?? floor,
          runStatus: status?.status ?? null,
          failureCode: status?.failureCode ?? null,
        };
      }),
    );
    return entries.filter((entry) => entry !== null);
  })();
  const chromeGrantsPromise = read(loadChromeGrants);
  const unattendedMembersPromise = read(() =>
    countUnattendedEnabledMembers(db),
  );
  const openQuestionsPromise = (async () => {
    const vp = await viewerPartyPromise;
    return read(() => readOpenQuestionsSummary(db, direct, vp?.id ?? null));
  })();
  const activeParcelsPromise = read(() =>
    readSavedCount(
      "active parcel count",
      ACTIVE_PARCELS_SNAPSHOT_KEY,
      activeParcelsSnapshotSchema,
      () => computeActiveParcelsCount(db, now),
      forceRefresh,
      db,
      scheduleRefresh,
    ),
  );
  const paymentMatchPromise = read(() =>
    readSavedCount(
      "payment match totals",
      PAYMENT_MATCH_SNAPSHOT_KEY,
      paymentMatchSnapshotSchema,
      () => readPaymentMatchSummary(db, BACKGROUND_ACCOUNT_LIMIT_MAX),
      forceRefresh,
      db,
      scheduleRefresh,
    ),
  );
  const runsByHourPromise = read(() =>
    readClockRunsByHour(db, viewer.userId, now),
  );
  const goalProgressHistoryPromise = read(loadGoalProgressHistorySafe);

  const [
    viewerParty,
    sourcesRes,
    qualityRes,
    pulseRes,
    mailSearchesRes,
    scheduledJobRuns,
    activeMembers,
    mailSettings,
    { runRows, activeMailImportKeySet },
    productAccountsSnap,
    itemizationAccountsSnap,
    failedRepairAccounts,
    mailAccountsSnap,
    { failedBrowserReads, latestProductBrowserSuccessAt },
    totalsRow,
    shopBackfills,
    chromeGrantRow,
    unattendedEnabledMembers,
    openQuestions,
    activeParcelsSnap,
    paymentMatchSnap,
    runsByHour,
    goalProgressHistory,
  ] = await settleAll([
    viewerPartyPromise,
    sourcesPromise,
    qualityPromise,
    pulsePromise,
    mailSearchesPromise,
    scheduledJobRunsPromise,
    activeMembersPromise,
    mailSettingsPromise,
    runsPromise,
    productAccountsPromise,
    itemizationAccountsPromise,
    failedRepairAccountsPromise,
    mailAccountsPromise,
    browserReadsPromise,
    totalsPromise,
    shopBackfillsPromise,
    chromeGrantsPromise,
    unattendedMembersPromise,
    openQuestionsPromise,
    activeParcelsPromise,
    paymentMatchPromise,
    runsByHourPromise,
    goalProgressHistoryPromise,
  ]);

  const savedInputs = [
    sourcesRes,
    qualityRes,
    pulseRes,
    mailSearchesRes,
    mailAccountsSnap,
    itemizationAccountsSnap,
    productAccountsSnap,
    paymentMatchSnap,
    activeParcelsSnap,
  ];
  if (savedInputs.some((input) => input.stale)) {
    options?.onStaleInput?.();
  }

  // The saved Sources copy may name mail imports that have since finished.
  const sources = sourcesRes.data && {
    ...sourcesRes.data,
    mailImportQueue: {
      ...sourcesRes.data.mailImportQueue,
      activeRuns: totalsRow?.mailImports ?? 0,
    },
    mailByMember: sourcesRes.data.mailByMember?.map((entry) => ({
      ...entry,
      queue: {
        ...entry.queue,
        activeRuns: totalsRow?.mailImportsByMember[entry.ledgerPartyId] ?? 0,
      },
    })),
  };
  const quality = qualityRes.data;
  const pulse = pulseRes.data;

  const memberUserToShortcode: Record<string, string> = {};
  const memberNameByCode: Record<string, string> = {};
  for (const m of activeMembers) {
    if (m.userId) memberUserToShortcode[m.userId] = m.shortcode;
    memberNameByCode[m.shortcode] = m.name;
  }

  const itemizationAccountsRes = itemizationAccountsSnap.data
    ? {
        rows: itemizationAccountsSnap.data.rows
          .slice(0, accountLimit)
          .map((row) => ({
            ...row,
            latestRepairFailed: failedRepairAccounts.has(
              row.vendorAccountShortcode,
            ),
          })),
        overlap: itemizationAccountsSnap.data.overlap,
        totals: itemizationAccountsSnap.data.totals,
      }
    : { rows: [], overlap: null, totals: null };

  const productAccountsRes = productAccountsSnap.data
    ? {
        rows: productAccountsSnap.data.rows.slice(0, accountLimit),
        overlap: productAccountsSnap.data.overlap,
        totals: productAccountsSnap.data.totals,
        failedByAccount: productAccountsSnap.data.failedByAccount,
      }
    : { rows: [], overlap: null, totals: null, failedByAccount: null };

  const mailAccountsRes = mailAccountsSnap.data
    ? {
        mailAccountRows: sliceMailAccountsPerMember(
          mailAccountsSnap.data.mailAccountRows,
          accountLimit,
        ),
        mailMemberSummary: mailAccountsSnap.data.mailMemberSummary,
        mailSummary: mailAccountsSnap.data.mailSummary,
      }
    : { mailAccountRows: [], mailMemberSummary: {}, mailSummary: null };

  const paymentMatchSummary = paymentMatchSnap.data
    ? {
        stats: paymentMatchSnap.data.stats,
        merchants: paymentMatchSnap.data.merchants.slice(0, accountLimit),
        merchantsTotal: paymentMatchSnap.data.merchantsTotal,
      }
    : null;

  const shaped = shapeRunRows(
    runRows,
    failedBrowserReads,
    viewer,
    viewerParty?.id ?? null,
  );

  return {
    directMember: direct,
    viewerPartyShortcode: viewerParty?.shortcode ?? null,
    accountLimit,
    historyEnabledAt: mailSettings.historyEnabledAt,
    inputComputedAt: {
      sources: sourcesRes.computedAt,
      quality: qualityRes.computedAt,
      pulse: pulseRes.computedAt,
      mailSearches: mailSearchesRes.computedAt,
      mailAccounts: mailAccountsSnap.computedAt,
      itemizationAccounts: itemizationAccountsSnap.computedAt,
      productAccounts: productAccountsSnap.computedAt,
      paymentMatch: paymentMatchSnap.computedAt,
      activeParcels: activeParcelsSnap.computedAt,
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
    activeParcelsCount: activeParcelsSnap.data?.count ?? null,
    paymentMatchStats: paymentMatchSummary?.stats ?? null,
    paymentMerchantRows: paymentMatchSummary?.merchants ?? null,
    paymentMerchantsTotal: paymentMatchSummary?.merchantsTotal ?? null,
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
    itemizationAccountRows: itemizationAccountsRes.rows,
    itemizationOverlap: itemizationAccountsRes.overlap,
    itemizationTotals: itemizationAccountsRes.totals,
    productAccountRows: productAccountsRes.rows,
    productOverlap: productAccountsRes.overlap,
    productTotals: productAccountsRes.totals,
    productFailedByAccount: productAccountsRes.failedByAccount,
    mailAccountRows: mailAccountsRes.mailAccountRows,
    mailMemberSummary: mailAccountsRes.mailMemberSummary,
    mailSummary: mailAccountsRes.mailSummary,
    goalProgressHistory,
    runsByHour,
  };
}
