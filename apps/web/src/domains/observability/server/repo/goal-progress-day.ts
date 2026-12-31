import type { BackgroundGoalTrend } from "@cubby/schemas/background-overview";
import type { WorkGoalId } from "@cubby/schemas/values/work-goals";
import { asc, gte, sql } from "drizzle-orm";
import { z } from "zod";

import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { goalProgressDay } from "~/server/db/retained-tables";
import { createLogger } from "~/server/observability/log";

import { readCohorts } from "./cohorts";
import { readAttachmentSearch } from "./coverage";
import { readEmailFunnels } from "./email";
import { readImportOrderEmailFraction } from "./import-order-email-progress";
import {
  readItemizationTotals,
  readMailboxSearches,
  readProductResearchTotals,
} from "./overview-shared";
import { readPaymentMatchStats } from "./purchases";

const log = createLogger("goal-progress-day");

const HISTORY_WINDOW_DAYS = 30;
const SINCE_WINDOW_DAYS = 7;
const MIN_TREND_POINTS = 2;
const MIN_ESTIMATE_POINTS = 5;
const MIN_ESTIMATE_SPAN_DAYS = 7;
const MAX_ESTIMATE_HORIZON_DAYS = 365;
const DAY_MS = 86_400_000;

export const goalProgressPointSchema = z.object({
  day: z.iso.date(),
  done: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});
export type GoalProgressPoint = z.infer<typeof goalProgressPointSchema>;

export type GoalFraction = {
  done: number;
  total: number;
};

type QualityScorecardRow = {
  entityType: string;
  totalRecords: number;
  completeRecords: number;
  checkCounts?: Record<string, { open: number; applicable: number }>;
};

export type HouseholdGoalFractionInputs = {
  mailboxes?:
    | readonly {
        searchesCompleted: number;
        searchesTotal: number;
        coverageInvalid?: boolean;
      }[]
    | null;
  emailFunnel?: {
    known: number;
    related: number;
    linked: number;
    waitingClassification: number;
  } | null;
  importOrderEmail?: GoalFraction | null;
  attachmentSearch?: {
    totalImages: number;
    photoVectorsReady: number;
    textVectorsReady: number;
    textVectorsStale: number;
    textVectorsMissing: number;
  } | null;
  qualityScorecard?: readonly QualityScorecardRow[] | null;
  itemizationTotals?: GoalFraction | null;
  productResearchTotals?: GoalFraction | null;
  paymentMatchStats?: {
    totalPurchaseCharges: number;
    matchedPurchaseCharges: number;
  } | null;
};

const safeFraction = (done: number, total: number): GoalFraction => ({
  done: Math.max(0, Math.trunc(done)),
  total: Math.max(0, Math.trunc(total)),
});

/** Single-owner fraction calculation for `find_old_order_email`. */
export function findOldMailFraction(
  mailboxes: HouseholdGoalFractionInputs["mailboxes"],
): GoalFraction | null {
  if (!mailboxes) return null;
  if (mailboxes.some((mb) => mb.coverageInvalid === true)) return null;
  let done = 0;
  let total = 0;
  for (const mb of mailboxes) {
    done += mb.searchesCompleted;
    total += mb.searchesTotal;
  }
  return safeFraction(done, total);
}

/**
 * Single-owner fraction calculation for `sort_retained_mail`:
 * done = known minus still waiting to be sorted.
 */
export function sortRetainedMailFraction(
  emailFunnel:
    | Pick<
        NonNullable<HouseholdGoalFractionInputs["emailFunnel"]>,
        "known" | "waitingClassification"
      >
    | null
    | undefined,
): GoalFraction | null {
  if (!emailFunnel) return null;
  return safeFraction(
    Math.max(0, emailFunnel.known - emailFunnel.waitingClassification),
    emailFunnel.known,
  );
}

/** Single-owner fraction calculation for `import_order_email`. */
export function importOrderEmailFraction(
  emailFunnel:
    | Pick<
        NonNullable<HouseholdGoalFractionInputs["emailFunnel"]>,
        "linked" | "related"
      >
    | null
    | undefined,
): GoalFraction | null {
  if (!emailFunnel) return null;
  return safeFraction(emailFunnel.linked, emailFunnel.related);
}

/** Single-owner fraction calculation for `itemize_purchases`. */
export function itemizePurchasesFraction(
  source: GoalFraction | QualityScorecardRow | null | undefined,
): GoalFraction | null {
  if (!source) return null;
  if ("done" in source && "total" in source) {
    return safeFraction(source.done, source.total);
  }
  const item = source.checkCounts?.purchase_itemization;
  if (!item) return null;
  return safeFraction(
    Math.max(0, item.applicable - item.open),
    item.applicable,
  );
}

/** Single-owner fraction calculation for `match_payments`. */
export function matchPaymentsFraction(
  paymentMatchStats: HouseholdGoalFractionInputs["paymentMatchStats"],
): GoalFraction | null {
  if (!paymentMatchStats) return null;
  return safeFraction(
    paymentMatchStats.matchedPurchaseCharges,
    paymentMatchStats.totalPurchaseCharges,
  );
}

/** Single-owner fraction calculation for `research_products`. */
export function researchProductsFraction(
  source: GoalFraction | QualityScorecardRow | null | undefined,
): GoalFraction | null {
  if (!source) return null;
  if ("done" in source && "total" in source) {
    return safeFraction(source.done, source.total);
  }
  return safeFraction(source.completeRecords, source.totalRecords);
}

/** Single-owner fraction calculation for `nutrition` (food products). */
export function nutritionFraction(
  productCard: QualityScorecardRow | null | undefined,
): GoalFraction | null {
  const food = productCard?.checkCounts?.product_nutrition;
  if (!food) return null;
  return safeFraction(
    Math.max(0, food.applicable - food.open),
    food.applicable,
  );
}

/** Single-owner fraction calculation for `photos_and_search`. */
export function photosAndSearchFraction(
  attachmentSearch: HouseholdGoalFractionInputs["attachmentSearch"],
): GoalFraction | null {
  if (!attachmentSearch) return null;
  const textTotal =
    attachmentSearch.textVectorsReady +
    attachmentSearch.textVectorsStale +
    attachmentSearch.textVectorsMissing;
  return safeFraction(
    attachmentSearch.photoVectorsReady + attachmentSearch.textVectorsReady,
    attachmentSearch.totalImages + textTotal,
  );
}

/**
 * Compute all household-wide, viewer-independent `fraction` goals whose inputs
 * are present. Missing inputs are omitted (never recorded as zero).
 */
export function computeHouseholdGoalFractions(
  inputs: HouseholdGoalFractionInputs,
): Array<{ goalId: WorkGoalId; done: number; total: number }> {
  const byEntity = new Map(
    (inputs.qualityScorecard ?? []).map((row) => [row.entityType, row]),
  );
  const candidates: Array<[WorkGoalId, GoalFraction | null]> = [
    ["find_old_order_email", findOldMailFraction(inputs.mailboxes)],
    ["sort_retained_mail", sortRetainedMailFraction(inputs.emailFunnel)],
    [
      "import_order_email",
      inputs.importOrderEmail !== undefined
        ? inputs.importOrderEmail
        : importOrderEmailFraction(inputs.emailFunnel),
    ],
    [
      "itemize_purchases",
      itemizePurchasesFraction(
        inputs.itemizationTotals !== undefined
          ? inputs.itemizationTotals
          : byEntity.get("purchase"),
      ),
    ],
    ["match_payments", matchPaymentsFraction(inputs.paymentMatchStats)],
    [
      "research_products",
      researchProductsFraction(
        inputs.productResearchTotals !== undefined
          ? inputs.productResearchTotals
          : byEntity.get("product"),
      ),
    ],
    ["nutrition", nutritionFraction(byEntity.get("product"))],
    ["photos_and_search", photosAndSearchFraction(inputs.attachmentSearch)],
  ];
  const out: Array<{ goalId: WorkGoalId; done: number; total: number }> = [];
  for (const [goalId, fraction] of candidates) {
    if (fraction) {
      out.push({ goalId, done: fraction.done, total: fraction.total });
    }
  }
  return out;
}

function parsePlainDateUtcMs(day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  return Date.UTC(y!, m! - 1, d);
}

function daysBetween(startDay: string, endDay: string): number {
  return Math.round(
    (parsePlainDateUtcMs(endDay) - parsePlainDateUtcMs(startDay)) / DAY_MS,
  );
}

const openWork = (p: GoalFraction): number => Math.max(0, p.total - p.done);

/**
 * Pure trend + finish-date projection for one fraction goal.
 *
 * - Returns `null` with fewer than 2 saved days.
 * - `sinceDay` is the oldest saved day within the last 7 days (falling back to
 *   the oldest saved point when none sits in the last 7 days).
 * - `doneChange` and `openChange` compare `sinceDay` to the current live value.
 * - `estimatedFinishDay` is `null` unless at least 5 saved days span at least
 *   7 days, current open work is > 0, net open fell over the window (so a
 *   growing total never invents a finish date), current live open is no higher
 *   than the last saved open count, open work declined (and never rose) across
 *   the most recent 3 saved days, those 3 days all sit inside the last 7 days
 *   (so missing days never hide a stall), and the linear projection is <= 365
 *   days out. The rate runs from the first saved day through today's live value.
 */
export function computeGoalTrend(
  savedPoints: readonly GoalProgressPoint[],
  current: GoalFraction,
  today: string,
): BackgroundGoalTrend | null {
  const byDay = new Map<string, GoalProgressPoint>();
  for (const point of savedPoints) {
    byDay.set(point.day, {
      day: point.day,
      done: Math.max(0, Math.trunc(point.done)),
      total: Math.max(0, Math.trunc(point.total)),
    });
  }
  const points = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
  if (points.length < MIN_TREND_POINTS) return null;

  const windowStart = shiftPlainDate(today, -SINCE_WINDOW_DAYS);
  const sincePoint = points.find((p) => p.day >= windowStart) ?? points[0]!;
  const currentOpen = openWork(current);
  const doneChange = Math.trunc(current.done) - sincePoint.done;
  const openChange = currentOpen - openWork(sincePoint);

  let estimatedFinishDay: string | null = null;
  if (points.length >= MIN_ESTIMATE_POINTS && currentOpen > 0) {
    const first = points[0]!;
    const last = points.at(-1)!;
    const spanDays = daysBetween(first.day, today);
    const firstOpen = openWork(first);
    const lastOpen = openWork(last);
    const netOpenDrop = firstOpen - currentOpen;
    const [r0, r1, r2] = points.slice(-3) as [
      GoalProgressPoint,
      GoalProgressPoint,
      GoalProgressPoint,
    ];
    const recentDeclined =
      r0.day >= windowStart &&
      openWork(r1) <= openWork(r0) &&
      openWork(r2) <= openWork(r1) &&
      openWork(r2) < openWork(r0);
    if (
      spanDays >= MIN_ESTIMATE_SPAN_DAYS &&
      netOpenDrop > 0 &&
      currentOpen <= lastOpen &&
      recentDeclined
    ) {
      const netDailyRate = netOpenDrop / spanDays;
      const daysRemaining = Math.ceil(currentOpen / netDailyRate);
      if (
        Number.isFinite(daysRemaining) &&
        daysRemaining > 0 &&
        daysRemaining <= MAX_ESTIMATE_HORIZON_DAYS
      ) {
        estimatedFinishDay = shiftPlainDate(today, daysRemaining);
      }
    }
  }

  return {
    points,
    sinceDay: sincePoint.day,
    doneChange,
    openChange,
    estimatedFinishDay,
  };
}

/** Read the last 30 days of saved progress across all goals in one small indexed query. */
export async function readGoalProgressHistory(
  db: Database,
  now: Date = new Date(),
): Promise<Record<string, GoalProgressPoint[]>> {
  const cutoff = shiftPlainDate(householdLocalDate(now), -HISTORY_WINDOW_DAYS);
  const rows = await repositoryQueries(db)
    .select({
      goalId: goalProgressDay.goalId,
      day: goalProgressDay.day,
      done: goalProgressDay.done,
      total: goalProgressDay.total,
    })
    .from(goalProgressDay)
    .where(gte(goalProgressDay.day, cutoff))
    .orderBy(asc(goalProgressDay.goalId), asc(goalProgressDay.day));

  const history: Record<string, GoalProgressPoint[]> = {};
  for (const row of rows) {
    const list = history[row.goalId] ?? [];
    list.push({ day: row.day, done: row.done, total: row.total });
    history[row.goalId] = list;
  }
  return history;
}

/**
 * Upsert today's (household local date) household-wide fraction rows from
 * already-loaded inputs. Missing inputs write nothing (never zero).
 */
export async function upsertDailyGoalProgress(
  db: Database,
  inputs: HouseholdGoalFractionInputs,
  now: Date = new Date(),
): Promise<
  Array<{ goalId: WorkGoalId; day: string; done: number; total: number }>
> {
  const day = householdLocalDate(now);
  const fractions = computeHouseholdGoalFractions(inputs);
  if (fractions.length === 0) return [];

  await repositoryQueries(db)
    .insert(goalProgressDay)
    .values(
      fractions.map((entry) => ({
        goalId: entry.goalId,
        day,
        done: entry.done,
        total: entry.total,
        recordedAt: now,
      })),
    )
    .onConflictDoUpdate({
      target: [goalProgressDay.goalId, goalProgressDay.day],
      set: {
        done: sql`excluded.done`,
        total: sql`excluded.total`,
        recordedAt: sql`excluded."recordedAt"`,
      },
    });

  return fractions.map((entry) => ({ ...entry, day }));
}

async function readSafe<T>(
  label: string,
  fn: () => Promise<T>,
): Promise<T | null> {
  try {
    return await fn();
  } catch (error) {
    log.warn("Daily goal progress input unavailable", { input: label, error });
    return null;
  }
}

/**
 * Viewer-independent daily progress recorder invoked from the dedicated
 * `daily_goal_progress` background queue job. Each input degrades independently
 * so a missing input writes nothing for its goals rather than zero.
 */
export async function recordDailyGoalProgress(
  db: Database,
  now: Date = new Date(),
) {
  const mailboxes = await readSafe("mailboxes", () =>
    readMailboxSearches(db, now),
  );
  const email = await readSafe("email_funnel", () => readEmailFunnels(db, now));
  const importOrderEmail = await readSafe("import_order_email", () =>
    readImportOrderEmailFraction(db),
  );
  const attachmentSearch = await readSafe("attachment_search", () =>
    readAttachmentSearch(db),
  );
  const cohorts = await readSafe("quality_cohorts", () => readCohorts(db));
  const itemizationTotals = await readSafe("itemization_totals", () =>
    readItemizationTotals(db),
  );
  const productResearchTotals = await readSafe("product_research_totals", () =>
    readProductResearchTotals(db),
  );
  const paymentMatchStats = await readSafe("payment_match_stats", () =>
    readPaymentMatchStats(db),
  );

  return upsertDailyGoalProgress(
    db,
    {
      mailboxes,
      emailFunnel: email
        ? {
            known: email.globalEmailFunnel.known,
            related: email.globalEmailFunnel.related,
            linked: email.globalEmailFunnel.linked,
            waitingClassification: email.queueStates.waitingClassification,
          }
        : null,
      importOrderEmail,
      attachmentSearch,
      qualityScorecard: cohorts?.entityScorecard ?? null,
      itemizationTotals,
      productResearchTotals,
      paymentMatchStats,
    },
    now,
  );
}
