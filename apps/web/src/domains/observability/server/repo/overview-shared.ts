import {
  fractionProgress,
  freshnessProgress,
  type BackgroundGoalAccount,
  type BackgroundGoalEntry,
  type BackgroundGoalSource,
  type GoalProgress,
} from "@cubby/schemas/background-overview";
import type { ActorContext } from "@cubby/schemas/context";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import {
  parseEntityId,
  parseShortcodeFor,
  type LedgerPartyShortcode,
  type RunShortcode,
  type VendorAccountShortcode,
  type VendorShortcode,
} from "@cubby/schemas/identifiers";
import {
  mailboxCoverage,
  summarizeMailSearchProgress,
  type MailboxCoverage,
  type MailboxScopedQuery,
} from "@cubby/schemas/mailbox-research";
import {
  providerGateProvider,
  type ProviderGateState,
} from "@cubby/schemas/provider-gate";
import {
  QUIET_HOURS_END,
  QUIET_HOURS_START,
} from "@cubby/schemas/values/client-constants";
import {
  WORK_GOAL_LABEL,
  type WorkGoalId,
} from "@cubby/schemas/values/work-goals";
import { researchChecks } from "@cubby/schemas/work-queue-policy";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";

import { IMAGE_PROCESSING_NEXT_ITEM_RULE } from "~/domains/image-processing/server/repo/image-processing";
import { NEEDS_YOU_NEXT_ITEM_RULE } from "~/domains/needs-you/server/repo/read-needs-you";
import { PRODUCT_COVER_NEXT_ITEM_RULE } from "~/domains/product/server/repo/cover-lookup";
import { CHROME_IDLE_NEXT_ITEM_RULE } from "~/domains/product/server/repo/unattended-product-research";
import {
  MAIL_DISCOVERY_HISTORICAL_RULE,
  MAIL_DISCOVERY_NEW_MAIL_RULE,
} from "~/domains/purchase-import/server/repo/gmail/discovery-admission";
import { MAIL_SORT_NEXT_ITEM_RULE } from "~/domains/purchase-import/server/repo/gmail/retained-classification-admission";
import {
  listGmailSyncTargets,
  listMemberMailboxes,
  listUnallocatedChargeSummaries,
} from "~/domains/purchase-import/server/repo/gmail/targets";
import { vendorSearchTerms } from "~/domains/purchase-import/server/repo/gmail/vendor-identity";
import { vendorMailQueries } from "~/domains/purchase-import/server/repo/gmail/vendor-mail-scope";
import { MAIL_IMPORT_NEXT_ITEM_RULE } from "~/domains/purchase-import/server/repo/mail-import-run";
import { readSenderAttributions } from "~/domains/purchase-money/server/repo/sender-attribution-read";
import {
  deriveWorkIdentity,
  runOutcomeLine,
  sanitizeRunErrorText,
  type RunPhraseContext,
  type RunPhraseRow,
} from "~/domains/run/server/run-phrases";
import { SHOP_NEXT_ITEM_RULE } from "~/domains/shop/server/repo/account-store";
import { NUTRITION_NEXT_ITEM_RULE } from "~/domains/work/server/repo/nutrition-repair-limits";
import { formatInstant } from "~/lib/date-format";
import { householdLocalDate } from "~/lib/household-date";
import { hourLabel, scheduleLabel } from "~/lib/household-schedule";
import {
  scheduledJobDescriptor,
  type LiveScheduledJobKey,
} from "~/lib/schedule-descriptors";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { mailboxCursor } from "~/server/db/retained-tables";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { waitingQualitySql } from "~/server/generic/data-quality/repo/exception-reasons";
import { isDirectMember } from "~/server/lib/member-actor";
import type { CronGateStatus } from "~/server/machinery/cron-gate/rpc";
import { createLogger } from "~/server/observability/log";

import { entityRecordCompleteSql } from "./cohorts";

const log = createLogger("overview-shared");

type CronGateEntry = CronGateStatus["gates"][number];
const jobSchedule = (key: LiveScheduledJobKey) =>
  scheduleLabel(scheduledJobDescriptor(key));
const checkState = entityQualityCheckState.enum;
const researchCheckKeys = [...researchChecks];

export const GOAL_META: Record<
  WorkGoalId,
  { target: string; nextItemRule: string; schedule: string | null }
> = {
  find_old_order_email: {
    target: "Search Gmail history for older receipts Cubby has not seen yet.",
    nextItemRule: MAIL_DISCOVERY_HISTORICAL_RULE,
    schedule: null,
  },
  read_new_mail: {
    target: "Poll connected Gmail mailboxes for newly arrived messages.",
    nextItemRule: MAIL_DISCOVERY_NEW_MAIL_RULE,
    schedule: jobSchedule("mailbox-discovery"),
  },
  sort_retained_mail: {
    target: "Decide whether saved emails are order-related before import.",
    nextItemRule: MAIL_SORT_NEXT_ITEM_RULE,
    schedule: null,
  },
  import_order_email: {
    target: "Link saved order emails already in Cubby to purchases.",
    nextItemRule: MAIL_IMPORT_NEXT_ITEM_RULE,
    schedule: jobSchedule("purchase-discovery"),
  },
  shop_order_history: {
    target: "Walk backwards through Shop orders and shipments.",
    nextItemRule: SHOP_NEXT_ITEM_RULE,
    schedule: jobSchedule("shop-sync"),
  },
  itemize_purchases: {
    target: "Replace bank-charge placeholders with itemized order lines.",
    nextItemRule: CHROME_IDLE_NEXT_ITEM_RULE,
    schedule: null,
  },
  match_payments: {
    target: "Pair posted bank and card rows with household purchases.",
    nextItemRule:
      "Auto-matches exact posted charges as orders arrive; ambiguous rows hold for member triage.",
    schedule: null,
  },
  research_products: {
    target: "Fill catalog identity, specs, and covers for household products.",
    nextItemRule: `${CHROME_IDLE_NEXT_ITEM_RULE} Covers: ${PRODUCT_COVER_NEXT_ITEM_RULE}`,
    schedule: jobSchedule("product-cover-lookup"),
  },
  nutrition: {
    target: "Complete nutrition facts for food products and recipes.",
    nextItemRule: NUTRITION_NEXT_ITEM_RULE,
    schedule: jobSchedule("daily-maintenance"),
  },
  parcels: {
    target:
      "Track active deliveries and link delivered parcels to their items.",
    nextItemRule:
      "Carrier tracking polls run every daytime slot ahead of Chrome idle repair and research.",
    schedule: jobSchedule("parcel-sync"),
  },
  photos_and_search: {
    target: "Embed household images and index records for search.",
    nextItemRule: IMAGE_PROCESSING_NEXT_ITEM_RULE,
    schedule: jobSchedule("embedding-sync"),
  },
  questions_for_you: {
    target: "Decisions and missing facts automation cannot settle alone.",
    nextItemRule: NEEDS_YOU_NEXT_ITEM_RULE,
    schedule: null,
  },
  system_upkeep: {
    target:
      "Routine maintenance, retention, derived rebuilds, and orphan recovery.",
    nextItemRule: "Each maintenance job runs at its own daytime slot.",
    schedule: jobSchedule("daily-maintenance"),
  },
};

/** Shared Run phrase SQL fragments across household and account reads. */
export const OVERVIEW_RUN_PHRASE_COLUMNS_SQL = sql`
  r.purpose, r.trigger, r.cause, r.status, r.input, r.progress, r."actorUserId",
  coalesce(u.name, lp.name, ${"Member"}) AS "actorName",
  r."ledgerPartyId"::text AS "ledgerPartyId", r."vendorId"::text AS "vendorId",
  r."failureCode", r."dispatchError", r."ordersSeen", r.imported, r.updated, r.skipped,
  lp.shortcode AS "memberShortcode", lp.name AS "partyName",
  v.shortcode AS "vendorShortcode", v.name AS "vendorName",
  va.shortcode AS "vendorAccountShortcode",
  parent.shortcode AS "parentShortcode", parent.purpose AS "parentPurpose",
  pred.shortcode AS "predecessorShortcode", pred.purpose AS "predecessorPurpose"`;

export const OVERVIEW_RUN_PHRASE_JOINS_SQL = sql`
  LEFT JOIN "user" u ON u.id = r."actorUserId"
  LEFT JOIN "LedgerParty" lp ON lp.id = r."ledgerPartyId" AND ${notDeleted("lp")}
  LEFT JOIN "Vendor" v ON v.id = r."vendorId" AND ${notDeleted("v")}
  LEFT JOIN "VendorAccount" va ON va.id = r."vendorAccountId" AND ${notDeleted("va")}
  LEFT JOIN "Run" parent ON parent.id = r."parentRunId" AND ${notDeleted("parent")}
  LEFT JOIN "Run" pred ON pred.id = r."predecessorRunId" AND ${notDeleted("pred")}`;

/** Reuses the household quality scorecard completeness predicate (single owner in `cohorts.ts`). */
export const PRODUCT_COMPLETE_SQL = entityRecordCompleteSql(
  "product",
  sql`q.checks`,
  sql`w.checks`,
);
export const PRODUCT_RESEARCH_GAP_SQL = sql`q.checks IS NOT NULL AND EXISTS (
  SELECT 1 FROM jsonb_each_text(q.checks) c(k, v)
  WHERE c.v = ${checkState.gap} AND c.k = ANY(${textArrayParam(researchCheckKeys)})
)`;

export type GoalTotals = {
  done: number;
  total: number;
  open: number;
};

/**
 * Shared checked-purchases CTE backing both the `itemize_purchases` live
 * overview (goal totals + per-account rows) and daily progress recording.
 */
export function checkedItemizationPurchasesCteSql(
  purchaseRulesVersion: number = storedEntryFor("purchase").rulesVersion,
) {
  return sql`
    SELECT p.id, p."vendorAccountId", q.checks->>'purchase_itemization' AS state
    FROM "Purchase" p
    JOIN "QualitySnapshot" q
      ON q."entityId" = p.id
      AND q.kind = ${"purchase"}
      AND q."rulesVersion" = ${purchaseRulesVersion}
    WHERE ${notDeleted("p")}
      AND q.checks->>'purchase_itemization' IS NOT NULL
      AND q.checks->>'purchase_itemization' IS DISTINCT FROM ${checkState.not_applicable}`;
}

/** Shared live household totals for `itemize_purchases` (same definition as the account query). */
export async function readItemizationTotals(db: Database): Promise<GoalTotals> {
  const { rows } = await repositoryQueries(db).execute<{
    total: number;
    open: number;
  }>(sql`
    WITH checked_purchases AS (
      ${checkedItemizationPurchasesCteSql()}
    )
    SELECT
      count(*)::int AS total,
      count(*) FILTER (WHERE state = ${checkState.gap})::int AS open
    FROM checked_purchases`);
  const total = rows[0]?.total ?? 0;
  const open = rows[0]?.open ?? 0;
  return {
    done: Math.max(0, total - open),
    total,
    open,
  };
}

/**
 * Shared product-completeness CTEs (`waits`, `all_products`) backing both the
 * `research_products` live overview (goal totals + per-account rows) and daily
 * progress recording.
 */
export function productCompletenessCtesSql(
  productRulesVersion: number = storedEntryFor("product").rulesVersion,
) {
  return sql`
    waits AS MATERIALIZED (
      SELECT w."entityId", to_jsonb(array_agg(w."check")) AS checks
      FROM "DataException" w
      WHERE w."entityKind" = ${"product"} AND ${waitingQualitySql(sql`w`)}
      GROUP BY w."entityId"
    ),
    all_products AS MATERIALIZED (
      SELECT pr.id AS "productId",
        (${PRODUCT_COMPLETE_SQL}) AS is_complete
      FROM "Product" pr
      LEFT JOIN "QualitySnapshot" q
        ON q."entityId" = pr.id
        AND q.kind = ${"product"}
        AND q."rulesVersion" = ${productRulesVersion}
      LEFT JOIN waits w ON w."entityId" = pr.id
      WHERE ${notDeleted("pr")}
    )`;
}

/** Shared live household totals for `research_products` (same definition as the account query). */
export async function readProductResearchTotals(
  db: Database,
): Promise<GoalTotals> {
  const { rows } = await repositoryQueries(db).execute<{
    total: number;
    done: number;
    open: number;
  }>(sql`
    WITH ${productCompletenessCtesSql()}
    SELECT
      count(*)::int AS total,
      count(*) FILTER (WHERE is_complete)::int AS done,
      count(*) FILTER (WHERE NOT is_complete)::int AS open
    FROM all_products`);
  const total = rows[0]?.total ?? 0;
  const done = rows[0]?.done ?? 0;
  const open = rows[0]?.open ?? 0;
  return { done, total, open };
}

export const safePartyCode = (
  c: string | null | undefined,
): LedgerPartyShortcode | null =>
  c ? parseShortcodeFor("ledgerParty", c) : null;
export const safeVendorCode = (
  c: string | null | undefined,
): VendorShortcode | null => (c ? parseShortcodeFor("vendor", c) : null);
export const safeAccountCode = (
  c: string | null | undefined,
): VendorAccountShortcode | null =>
  c ? parseShortcodeFor("vendorAccount", c) : null;
export const safeRunCode = (
  c: string | null | undefined,
): RunShortcode | null => (c ? parseShortcodeFor("run", c) : null);

export const formatDayShort = (iso: string | null): string | null => {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? formatInstant(d, "dateShort") : null;
};
/** A clock time, with its date when it falls on another household day. */
export const formatClockShort = (
  iso: string | null,
  now: Date,
): string | null => {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return null;
  return formatInstant(
    d,
    householdLocalDate(d) === householdLocalDate(now)
      ? "clock"
      : "monthDayTime",
  );
};

export const quietHoursSummary = (active: boolean, untilAt: string | null) => {
  const window = `${hourLabel(QUIET_HOURS_START)}–${hourLabel(QUIET_HOURS_END)} PT`;
  return active && untilAt
    ? `Quiet hours active (${window}); routine work resumes at ${hourLabel(QUIET_HOURS_END)} PT.`
    : `Automatic work pauses during quiet hours (${window}).`;
};

export const makeBlocker = (
  summary: string,
  actor: NonNullable<BackgroundGoalEntry["blocker"]>["actor"],
  untilAt: string | null = null,
  untilLabel: string | null = null,
): NonNullable<BackgroundGoalEntry["blocker"]> => ({
  summary,
  actor,
  untilAt,
  untilLabel,
});

export const quietHoursBlocker = (active: boolean, untilAt: string | null) =>
  active
    ? makeBlocker(
        "Quiet hours",
        "quiet_hours",
        untilAt,
        `Until ${hourLabel(QUIET_HOURS_END)} PT`,
      )
    : null;

export const rateLimitBlocker = (
  summary: string,
  untilAt: string | null,
  now: Date,
) =>
  makeBlocker(
    summary,
    "provider",
    untilAt,
    untilAt ? `Retry ${formatClockShort(untilAt, now)}` : null,
  );

/** Direct-owner guard for Chrome-derived details, matching `repo/run.ts:428-454`. */
const isDirectBrowserOwner = (
  viewer: ActorContext,
  viewerPartyId: string | null,
  row: { actorUserId: string | null; ledgerPartyId: string | null },
): boolean =>
  isDirectMember(viewer) &&
  viewerPartyId !== null &&
  row.actorUserId === viewer.userId &&
  row.ledgerPartyId === viewerPartyId;

function extractRedirectOrigin(input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  const obj = input as Record<string, unknown>;
  if (typeof obj.observedRedirectOrigin === "string")
    return obj.observedRedirectOrigin;
  const nested = obj.observedRedirect;
  return nested &&
    typeof nested === "object" &&
    typeof (nested as Record<string, unknown>).origin === "string"
    ? ((nested as Record<string, unknown>).origin as string)
    : null;
}

export type OverviewRunPhraseRow = RunPhraseRow & {
  ledgerPartyId: string | null;
  vendorName: string | null;
  partyName: string | null;
  parentShortcode?: string | null;
  parentPurpose?: string | null;
  predecessorShortcode?: string | null;
  predecessorPurpose?: string | null;
  stalled?: boolean;
};

/** Shared Run phrase + Chrome privacy redaction for both overview reads. */
export function describeOverviewRun(
  row: OverviewRunPhraseRow,
  viewer: ActorContext,
  viewerPartyId: string | null,
) {
  const ctx: RunPhraseContext = {
    viewerUserId: viewer.userId,
    vendorName: row.vendorName,
    partyName: row.partyName,
    parent: row.parentShortcode
      ? {
          entity: "run",
          code: row.parentShortcode,
          label: row.parentPurpose ?? null,
        }
      : null,
    predecessor: row.predecessorShortcode
      ? {
          entity: "run",
          code: row.predecessorShortcode,
          label: row.predecessorPurpose ?? null,
        }
      : null,
    importRecord: null,
    emailSubjects: [],
    mailboxLabel: null,
    successorCode: null,
    displayStatus: row.status,
    stalled: row.stalled ?? false,
    outcomeCounts: null,
    workProgress: null,
    wallTime: "",
  };
  const workId = deriveWorkIdentity(row, ctx);
  const directOwner = isDirectBrowserOwner(viewer, viewerPartyId, row);
  const hideResult =
    !directOwner &&
    typeof row.input === "object" &&
    row.input !== null &&
    (row.input as Record<string, unknown>).kind === "browser_evidence";
  return {
    goalId: workId.goalId,
    goalLabel: workId.goalLabel,
    subject: workId.subject,
    reason: hideResult ? null : workId.reason,
    outcome: hideResult ? null : runOutcomeLine(row, ctx),
    error: hideResult
      ? null
      : row.dispatchError
        ? sanitizeRunErrorText(row.dispatchError)
        : row.failureCode,
    redirectOrigin: directOwner ? extractRedirectOrigin(row.input) : null,
  };
}

/** Shared Gmail search progress counter used by both household and account reads. */
export function sumMailSearchProgress(
  coverage: MailboxCoverage | null,
  queries: readonly MailboxScopedQuery[],
  recentChargeKeys?: readonly string[],
) {
  const p = summarizeMailSearchProgress(coverage, queries, recentChargeKeys);
  return {
    completed: p.vendors.completed + p.charges.completed + p.senders.completed,
    total: p.vendors.total + p.charges.total + p.senders.total,
  };
}

/** Holds a per-member ordinal, never the raw Google account id. */
export const mailboxSearchesSchema = z.array(
  z.object({
    memberShortcode: z.string(),
    memberName: z.string(),
    /** Opaque 1-based per-member ordinal; raw Google account ids never enter snapshots or responses. */
    mailboxOrdinal: z.number().int().positive(),
    lastPolledAt: z.string().nullable(),
    searchesCompleted: z.number().int().nonnegative(),
    searchesTotal: z.number().int().nonnegative(),
    /** True when a non-null stored coverage value failed schema parsing (distinct from absent coverage). */
    coverageInvalid: z.boolean().optional(),
  }),
);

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
    let parsedCoverage: MailboxCoverage | null = null;
    let coverageInvalid = false;
    if (cursor?.coverage !== null && cursor?.coverage !== undefined) {
      const parsed = mailboxCoverage.safeParse(cursor.coverage);
      if (parsed.success) {
        parsedCoverage = parsed.data;
      } else {
        coverageInvalid = true;
        log.warn("Malformed mailbox coverage", {
          memberShortcode: mb.memberShortcode,
          mailboxOrdinal,
          issueCount: parsed.error.issues.length,
        });
      }
    }
    const sums = coverageInvalid
      ? { completed: 0, total: 0 }
      : sumMailSearchProgress(
          parsedCoverage,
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
      ...(coverageInvalid ? { coverageInvalid: true } : {}),
    };
  });
}

/** Verified Gmail discovery targets for one Vendor (no browserDomains or unverified senders). */
export async function loadVerifiedVendorMailTargets(
  db: Database,
  vendorRow: {
    id: string;
    shortcode: string;
    website: string | null;
    orderEmailSenders: readonly string[];
  },
): Promise<{ verifiedSenders: string[]; queries: MailboxScopedQuery[] }> {
  const attributions = vendorRow.orderEmailSenders.length
    ? await readSenderAttributions(db, [...vendorRow.orderEmailSenders])
    : [];
  const trusted = new Map(attributions.map((r) => [r.sender, r.vendorId]));
  const verifiedSenders = [
    ...new Set(
      vendorRow.orderEmailSenders
        .map((a) => a.trim().toLowerCase())
        .filter((a) => trusted.get(a) === vendorRow.shortcode),
    ),
  ];
  return {
    verifiedSenders,
    queries: vendorMailQueries(
      parseEntityId("vendor", vendorRow.id),
      vendorSearchTerms({
        website: vendorRow.website,
        orderEmailSenders: verifiedSenders,
      }),
    ),
  };
}

export const blockedCronGates = (
  gate: CronGateStatus | null,
  nowMs: number,
): CronGateEntry[] =>
  (gate?.gates ?? []).filter(
    (e) =>
      e.status !== "open" &&
      e.blockedUntilMs !== null &&
      e.blockedUntilMs > nowMs,
  );

/** CronGate keys Gmail by account id; the overview keys it by member. */
export const memberGateKey = (
  provider: string,
  memberUserToShortcode: Readonly<Record<string, string>>,
): string =>
  provider.startsWith("gmail:")
    ? `gmail:${memberUserToShortcode[provider.slice(6)] ?? "unknown"}`
    : provider;

/** Overlay live CronGate status onto retained provider gates by real `gateKey` (including `gmail:<userId>`). */
export function mergeLiveProviderGates(
  retainedGates: readonly ProviderGateState[],
  gate: CronGateStatus | null,
  memberUserToShortcode: Readonly<Record<string, string>>,
  now: Date,
): ProviderGateState[] {
  const nowMs = now.getTime();
  const liveByKey = new Map<string, CronGateEntry>();
  for (const entry of gate?.gates ?? []) {
    liveByKey.set(memberGateKey(entry.provider, memberUserToShortcode), entry);
  }
  const apply = (
    base: ProviderGateState,
    live: CronGateEntry,
  ): ProviderGateState => {
    const blocked =
      live.status !== "open" &&
      live.blockedUntilMs !== null &&
      live.blockedUntilMs > nowMs;
    return {
      ...base,
      status: blocked ? live.status : "open",
      blockedUntil:
        blocked && live.blockedUntilMs !== null
          ? new Date(live.blockedUntilMs).toISOString()
          : null,
      streak: live.streak,
      upstream429Count: live.upstream429Count,
      updatedAt: new Date(live.updatedAtMs).toISOString(),
    };
  };
  const seen = new Set<string>();
  const merged = retainedGates.map((existing) => {
    seen.add(existing.gateKey);
    const live =
      liveByKey.get(existing.gateKey) ?? liveByKey.get(existing.provider);
    if (live) return apply(existing, live);
    return existing.status !== "open" &&
      existing.blockedUntil &&
      Date.parse(existing.blockedUntil) <= nowMs
      ? { ...existing, status: "open" as const, blockedUntil: null }
      : existing;
  });
  for (const [gateKey, live] of liveByKey) {
    if (seen.has(gateKey)) continue;
    const parsed = providerGateProvider.safeParse(gateKey.split(":", 1)[0]);
    if (!parsed.success) continue;
    merged.push(
      apply(
        {
          gateKey,
          provider: parsed.data,
          label: gateKey,
          connected: true,
          status: "open",
          blockedUntil: null,
          streak: 0,
          upstream429Count: 0,
          localDeferralCount: 0,
          lastErrorDetail: null,
          waitingRunCount: 0,
          updatedAt: null,
        },
        live,
      ),
    );
  }
  return merged;
}

const DEFAULT_STATE_LABELS: Record<BackgroundGoalEntry["state"], string> = {
  running: "Running",
  waiting: "Waiting",
  paused: "Paused",
  off: "Off",
  failed: "Failed",
  done: "Caught up",
  unknown: "Unknown",
};

export const goalStateLabel = (
  state: BackgroundGoalEntry["state"],
  overrides?: Partial<Record<BackgroundGoalEntry["state"], string>>,
): string => overrides?.[state] ?? DEFAULT_STATE_LABELS[state];

export const fractionMeasure = (
  label: string,
  done: number,
  total: number,
  unit: string,
  detail: string | null = null,
) =>
  total > 0
    ? { label, progress: fractionProgress(done, total, unit, { detail }) }
    : null;

export function makeGoal(
  params: Pick<BackgroundGoalEntry, "id" | "progress" | "state" | "reason"> &
    Partial<
      Pick<
        BackgroundGoalEntry,
        | "secondaryMeasure"
        | "stateLabel"
        | "blocker"
        | "nextAt"
        | "overlapNote"
        | "oldestWaitingAt"
        | "trend"
        | "sources"
      >
    >,
): BackgroundGoalEntry {
  const meta = GOAL_META[params.id];
  return {
    id: params.id,
    label: WORK_GOAL_LABEL[params.id],
    target: meta.target,
    progress: params.progress,
    secondaryMeasure: params.secondaryMeasure ?? null,
    state: params.state,
    stateLabel: params.stateLabel ?? goalStateLabel(params.state),
    reason: params.reason,
    nextItemRule: meta.nextItemRule,
    schedule: meta.schedule,
    blocker: params.blocker ?? null,
    nextAt: params.nextAt ?? null,
    overlapNote: params.overlapNote ?? null,
    oldestWaitingAt: params.oldestWaitingAt ?? null,
    trend: params.trend ?? null,
    sources: params.sources ?? [],
  };
}

export const unknownGoal = (
  id: WorkGoalId,
  reason: string,
  extra?: Pick<Partial<BackgroundGoalEntry>, "blocker" | "nextAt">,
): BackgroundGoalEntry =>
  makeGoal({
    id,
    progress: freshnessProgress(null, "Unavailable"),
    state: "unknown",
    reason,
    ...extra,
  });

export function makeGoalSource(params: {
  id: string;
  label: string;
  memberShortcode?: LedgerPartyShortcode | null;
  progress: GoalProgress;
  state: BackgroundGoalSource["state"];
  stateLabel?: string;
  reason: string;
  blocker?: string | null;
  nextAt?: string | null;
  accounts?: BackgroundGoalAccount[];
  accountsTotal?: number;
  measures?: BackgroundGoalSource["measures"];
  overlap?: BackgroundGoalSource["overlap"];
}): BackgroundGoalSource {
  const accounts = params.accounts ?? [];
  const accountsTotal = params.accountsTotal ?? accounts.length;
  return {
    id: params.id,
    label: params.label,
    memberShortcode: params.memberShortcode ?? null,
    progress: params.progress,
    state: params.state,
    stateLabel: params.stateLabel ?? goalStateLabel(params.state),
    reason: params.reason,
    blocker: params.blocker ?? null,
    nextAt: params.nextAt ?? null,
    accounts,
    accountsTotal,
    accountsTruncated: accountsTotal > accounts.length,
    measures: params.measures ?? null,
    overlap: params.overlap ?? null,
  };
}
