import {
  calendarBeneficiarySource,
  calendarMealSource,
  calendarTaskSource,
  calendarExpenseSource,
  calendarProjectSource,
  calendarPurchaseSource,
  calendarPlantingSource,
  calendarShipmentSource,
  calendarOutingSource,
  rawCalendarMealSource,
  rawCalendarTaskSource,
  rawCalendarExpenseSource,
  rawCalendarProjectSource,
} from "@cubby/schemas/calendar";
import type {
  CalendarDaySummary,
  CalendarDayTotals,
  CalendarDetailInput,
  CalendarEventItem,
  CalendarItem,
  CalendarItemKeyFacts,
  CalendarItemKind,
  CalendarItemLateFacts,
  CalendarOverviewDay,
  CalendarOverviewItem,
  CalendarOverviewOut,
  CalendarSourceKind,
  CalendarRangeInput,
  CalendarRangeOut,
  CalendarTimelineOut,
  EntityCalendarSourceKind,
} from "@cubby/schemas/calendar";
import {
  CALENDAR_OVERVIEW_SPEND_FLOOR,
  calendarOverviewDrawsShipments,
  calendarOverviewScale,
  calendarSources,
  calendarItemKey,
  calendarItemLateDays,
  calendarSourceMatches,
  matchesCalendarMembers,
} from "@cubby/schemas/calendar";
import { CALENDAR_KIND_SPECS } from "@cubby/schemas/calendar-kind-spec";
import { calendarSourceKind } from "@cubby/schemas/calendar-kinds";
import type { RawCalendarItem } from "@cubby/schemas/calendar-raw-read";
import { entityRefKey } from "@cubby/schemas/entity";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  type ExpenseId,
  type LedgerPartyShortcode,
  parseEntityId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import {
  type MealType,
  mealTypeRank,
} from "@cubby/schemas/meal-classification";
import { rawMealOutput } from "@cubby/schemas/meal-raw-read";
import type { MeasureEstimate } from "@cubby/schemas/nutrition";
import { cents, dollars } from "@cubby/schemas/values/money";
import {
  type RawCalendarScheduleOut,
  rawExpenseOut,
  rawTaskOut,
} from "@cubby/schemas/work-raw-read";
import type { SQL } from "drizzle-orm";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import type { z } from "zod";

import { withCalendarCards } from "~/domains/calendar/server/policy/calendar-card";
import {
  type ExpenseSpendingAllocationRow,
  loadExpenseSpendingAllocations,
} from "~/domains/expense/server/repo/expense-spending-allocation";
import { expenseScaffold } from "~/domains/expense/server/repo/lookup";
import {
  plantingScaffold,
  readPlantingsByIds,
} from "~/domains/garden/server/repo/garden";
import {
  isMine,
  isMineSql,
  recordPartySql,
} from "~/domains/ledger-party/server/repo/record-party";
import { mealScaffold } from "~/domains/meal/server/repo/crud";
import { outingScaffold } from "~/domains/outing/server/repo/outing";
import { projectScaffold } from "~/domains/project/server/repo/lookup";
import { loadProjectDateWindows } from "~/domains/project/server/repo/subtree";
// The scaffold registers the read ports used by Purchase field reads.
import { purchaseScaffold } from "~/domains/purchase/server/repo/purchase";
import { loadPurchaseSpending } from "~/domains/purchase/server/repo/purchase-spending";
import { shipmentScaffold } from "~/domains/shipment/server/repo/entity-repository";
import { readTasksByIds } from "~/domains/task/server/repo/crud";
import { effectiveTaskDueDateSql } from "~/domains/task/server/repo/helpers";
import { taskScaffold } from "~/domains/task/server/repo/lookup";
import { shiftPlainDate } from "~/lib/household-date";
import { aggregateEstimates } from "~/lib/nutrition-estimates";
import { effectiveTaskDueDate } from "~/lib/task-dates";
import type { Database } from "~/server/db";
import {
  expenseCostDollarsSql,
  plannedExpense,
} from "~/server/db/computed/expense-aggregate-sql";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  expense,
  ledgerParty,
  meal,
  mealFoodEntry,
  mealRecipePortion,
  outing,
  planting,
  product,
  productCategory,
  project,
  purchase,
  shipment,
  spendingCategory,
  task,
} from "~/server/db/schema";
import { resolvePublicEntityDisplayCovers } from "~/server/entity-kernel/repo/entity-display-image";
import { publicFieldEnvelopeBatch } from "~/server/generic/derived/repo/public-read";
import type { PageFieldReadContexts } from "~/server/generic/derived/repo/read-context";
import type { NestedListScaffold } from "~/server/generic/list/repo/list";

import { loadCalendarEventItems } from "./calendar-events";
import { loadCalendarOutingItems } from "./calendar-outings";
import {
  loadCalendarPlantings,
  loadCalendarPlantingSeasons,
  loadSchedulePlantingIds,
  loadTimelinePlantings,
  mapPlantingItems,
  mapPlantingSeasons,
} from "./calendar-plantings";
import { loadCalendarShipmentItems } from "./calendar-shipments";

const NO_MEALS: MeasureEstimate = { status: "unavailable", reason: "empty" };

const sourceTables = {
  meal,
  task,
  spending: expense,
  project,
  planting,
  shipment,
  outing,
};
const sourceScaffolds = {
  meal: mealScaffold,
  task: taskScaffold,
  spending: expenseScaffold,
  project: projectScaffold,
  planting: plantingScaffold,
  shipment: shipmentScaffold,
  outing: outingScaffold,
} satisfies Record<
  EntityCalendarSourceKind,
  NestedListScaffold<
    "meal" | "task" | "expense" | "project" | "planting" | "shipment" | "outing"
  >
>;

/** Use the source's prepared list population, including derived fields and
 * related scopes, before calendar hydration and date layout. Keep this predicate
 * in plain table queries: Drizzle relational hydration rewrites nested columns
 * to its outer alias, corrupting the matchingIds subquery. Hydrate by IDs. */
const calendarSourceWhere = async (
  db: Database,
  input: CalendarRangeInput,
  kind: EntityCalendarSourceKind,
): Promise<SQL> => {
  if (!calendarSourceMatches(kind, input)) return sql`false`;
  const scaffold = sourceScaffolds[kind];
  const filters = input.filters?.[kind] ?? {};
  const context = await scaffold.context(db, { filters, readIntent: "count" });
  const ids = scaffold.matchingIds(filters, { context });
  return sql`${sourceTables[kind].id} IN ${ids}`;
};

// Calendar hydration requests only the fields used below. Full entity reads
// also load media and relation collections that the range never consumes.
const calendarMealRead = rawMealOutput.pick({
  id: true,
  displayName: true,
  name: true,
  date: true,
  mealType: true,
  mealKind: true,
  sortOrder: true,
  recipeNames: true,
  totals: true,
  dataQuality: true,
});
const calendarTaskRead = rawTaskOut.pick({
  id: true,
  name: true,
  due: true,
  status: true,
  trade: true,
  assigneeId: true,
  fieldResolutions: true,
  projectId: true,
  projectName: true,
  subjectProductId: true,
  subjectProductName: true,
});
const calendarExpenseRead = rawExpenseOut.pick({
  id: true,
  name: true,
  date: true,
  future: true,
  cost: true,
  trade: true,
  vendor: true,
  fieldResolutions: true,
  projectId: true,
  projectName: true,
  productId: true,
  productName: true,
});

// The overview's day figures, labels and member attribution read only these.
const compactMealRead = rawMealOutput.pick({
  id: true,
  displayName: true,
  date: true,
  mealType: true,
});
const compactTaskRead = rawTaskOut.pick({
  id: true,
  name: true,
  due: true,
  status: true,
  assigneeId: true,
});
const compactTaskUnassignedRead = compactTaskRead.omit({ assigneeId: true });
const compactExpenseRead = rawExpenseOut.pick({
  id: true,
  name: true,
  date: true,
  future: true,
  cost: true,
});

type CalendarPage = { limit: number; offset: number };
/** A source's fields, and whether its field facts load for envelopes. */
type SourceRead<S extends z.ZodObject> = { schema: S; fieldReads: boolean };

const loadCalendarMeals = async <S extends z.ZodObject>(
  db: Database,
  input: CalendarRangeInput,
  endInclusive: string,
  read: SourceRead<S>,
  page?: CalendarPage,
) => {
  if (!calendarSourceMatches("meal", input))
    return { rows: [] as z.output<S>[], hasMore: false, fieldReads: undefined };
  const condition = await calendarSourceWhere(db, input, "meal");
  const query = getDb(db)
    .select({ code: meal.shortcode })
    .from(meal)
    .where(
      and(
        condition,
        gte(meal[calendarSources.meal.dates[0]], input.startDate),
        lte(meal[calendarSources.meal.dates[0]], endInclusive),
      ),
    )
    .orderBy(asc(meal.date), asc(meal.id));
  const codes = page
    ? await query.limit(page.limit).offset(page.offset)
    : await query;
  const loaded = await mealScaffold.get(
    db,
    codes.map((row) => row.code),
    Object.keys(read.schema.shape),
    undefined,
    { includeFieldReads: read.fieldReads },
  );
  return {
    rows: loaded.data.map((row) => read.schema.parse(row)),
    hasMore: page !== undefined && codes.length === page.limit,
    fieldReads: loaded.fieldReads,
  };
};

const loadCalendarTasks = async <S extends z.ZodObject>(
  db: Database,
  input: CalendarRangeInput,
  endInclusive: string,
  read: SourceRead<S>,
  page?: CalendarPage,
) => {
  if (!calendarSourceMatches("task", input))
    return { rows: [] as z.output<S>[], hasMore: false, fieldReads: undefined };
  const condition = await calendarSourceWhere(db, input, "task");
  const query = getDb(db)
    .select({ code: task.shortcode })
    .from(task)
    .where(
      and(
        condition,
        or(isNotNull(task.dueDate), isNotNull(task.dueEndDate)),
        lte(sql`coalesce(${task.dueDate}, ${task.dueEndDate})`, endInclusive),
        gte(effectiveTaskDueDateSql(), input.startDate),
      ),
    )
    .orderBy(asc(task.dueDate), asc(task.name), asc(task.id));
  const codes = page
    ? await query.limit(page.limit).offset(page.offset)
    : await query;
  const loaded = await taskScaffold.get(
    db,
    codes.map((row) => row.code),
    Object.keys(read.schema.shape),
    undefined,
    { includeFieldReads: read.fieldReads },
  );
  return {
    rows: loaded.data.map((row) => read.schema.parse(row)),
    hasMore: page !== undefined && codes.length === page.limit,
    fieldReads: loaded.fieldReads,
  };
};

type ExpenseOrderAttribution = {
  hasPurchase: boolean;
  purchaserId: LedgerPartyShortcode | null;
};

const loadCalendarExpenses = async <S extends z.ZodObject>(
  db: Database,
  input: CalendarRangeInput,
  endInclusive: string,
  read: SourceRead<S>,
  mineMember: LedgerPartyShortcode | null,
) => {
  if (!calendarSourceMatches("spending", input))
    return {
      rows: [] as z.output<S>[],
      fieldReads: undefined,
      attributionByCode: new Map<string, ExpenseOrderAttribution>(),
    };
  const condition = await calendarSourceWhere(db, input, "spending");
  const memberFilter = hasMemberFilter(input);
  const codes = await getDb(db)
    .select({
      code: expense.shortcode,
      hasPurchase: sql<boolean>`${expense.purchaseId} IS NOT NULL`,
      party: memberFilter
        ? sql<LedgerPartyShortcode | null>`CASE WHEN ${expense.purchaseId} IS NOT NULL THEN ${recordPartySql("expense", sql`${expense.id}`)} END`
        : sql<LedgerPartyShortcode | null>`NULL`,
    })
    .from(expense)
    .where(
      and(
        condition,
        or(isNull(expense.purchaseId), eq(expense.future, true)),
        ...(mineMember
          ? [isMineSql("expense", sql`${expense.id}`, mineMember)]
          : []),
        sql`NOT (coalesce(${expense.cost}, 0) = 0 AND coalesce(${expense.productQuantity}, 0) < 0)`,
        isNotNull(expense[calendarSources.spending.dates[0]]),
        gte(expense[calendarSources.spending.dates[0]], input.startDate),
        lte(expense[calendarSources.spending.dates[0]], endInclusive),
      ),
    )
    .orderBy(asc(expense.date), asc(expense.name));
  const attributionByCode = new Map<string, ExpenseOrderAttribution>(
    codes.map((row) => [
      row.code,
      { hasPurchase: row.hasPurchase, purchaserId: row.party ?? null },
    ]),
  );
  const loaded = await expenseScaffold.get(
    db,
    codes.map((row) => row.code),
    Object.keys(read.schema.shape),
    undefined,
    { includeFieldReads: read.fieldReads },
  );
  return {
    rows: loaded.data.map((row) => read.schema.parse(row)),
    fieldReads: loaded.fieldReads,
    attributionByCode,
  };
};

const loadCalendarPurchaseItems = async (
  db: Database,
  input: CalendarRangeInput,
  mineMember: LedgerPartyShortcode | null,
): Promise<{
  items: RawCalendarItem[];
  partiesByCode: Map<string, LedgerPartyShortcode | null>;
}> => {
  if (!calendarSourceMatches("spending", input))
    return { items: [], partiesByCode: new Map() };
  const filters = input.filters?.spending;
  const hasFilters =
    filters &&
    Object.entries(filters).some(
      ([key, value]) => value !== undefined && !key.startsWith("includeSub"),
    );
  const events = await loadPurchaseSpending(db, {
    startDate: input.startDate,
    endDateExclusive: input.endDateExclusive,
    expenseCondition: hasFilters
      ? await calendarSourceWhere(db, input, "spending")
      : undefined,
  });
  const nonDiscard = events.filter(
    (event) =>
      !(
        event.lines.length > 0 &&
        event.lines.every(
          ({ line }) =>
            (line.cost ?? 0) === 0 && (line.productQuantity ?? 0) < 0,
        )
      ),
  );
  const purchaseCodes = [
    ...new Set(nonDiscard.map((event) => event.purchase.id)),
  ];
  const partiesByCode = new Map<string, LedgerPartyShortcode | null>();
  if (
    purchaseCodes.length > 0 &&
    (mineMember !== null || hasMemberFilter(input))
  ) {
    const partyRows = await getDb(db)
      .select({
        shortcode: purchase.shortcode,
        party: recordPartySql("purchase", sql`${purchase.id}`),
      })
      .from(purchase)
      .where(
        and(inArray(purchase.shortcode, purchaseCodes), notDeleted(purchase)),
      );
    for (const row of partyRows) partiesByCode.set(row.shortcode, row.party);
  }
  const visible = mineMember
    ? nonDiscard.filter((event) =>
        isMine(partiesByCode.get(event.purchase.id), mineMember),
      )
    : nonDiscard;
  return {
    partiesByCode,
    items: visible.map((event) => ({
      kind: purchaseScaffold.entity,
      id: event.purchase.id,
      title: event.purchase.vendorName ?? event.purchase.title,
      vendor: event.purchase.vendorName,
      occurrence: event.occurrence,
      startDate: event.date,
      endDateExclusive: shiftPlainDate(event.date, 1),
      interaction: "read-only",
      cost: event.amount,
      ledgerAmount: event.ledgerAmount,
      basis: event.basis,
      dateBasis: event.dateBasis,
      evidenceNote:
        event.ambiguities.length > 0
          ? "Some refund evidence could not be matched uniquely. Review the full purchase."
          : undefined,
      purchaser: event.purchase.purchaser,
      lines: event.lines.map(({ line }) => ({
        id: line.id,
        name: line.name,
        cost: line.cost,
        lineKind: line.lineKind,
        productId: line.productId,
        productName: line.productName,
        productQuantity: line.productQuantity,
        productImage: null,
      })),
      displayImages: [],
    })),
  };
};

const loadCalendarProjects = async (
  db: Database,
  input: CalendarRangeInput,
) => {
  if (!calendarSourceMatches("project", input)) return [];
  const condition = await calendarSourceWhere(db, input, "project");
  const rows = await getDb(db)
    .select({
      id: project.id,
      shortcode: project.shortcode,
      name: project.name,
      emoji: project.emoji,
      status: project.status,
      kind: project.kind,
    })
    .from(project)
    .where(condition);
  if (rows.length === 0) return [];
  const counts = await getDb(db)
    .select({
      projectId: task.projectId,
      total: sql<number>`count(*)::int`,
      done: sql<number>`count(*) filter (where ${eq(task.status, "done")})::int`,
    })
    .from(task)
    .where(
      and(
        inArray(
          task.projectId,
          rows.map((row) => row.id),
        ),
        notDeleted(task),
      ),
    )
    .groupBy(task.projectId);
  const progressByProject = new Map(
    counts
      .filter((row): row is typeof row & { projectId: string } =>
        Boolean(row.projectId),
      )
      .map((row) => [
        row.projectId,
        row.total > 0 ? { done: row.done, total: row.total } : null,
      ]),
  );
  return rows.map((row) => ({
    ...row,
    taskProgress: progressByProject.get(row.id) ?? null,
  }));
};

const mapMealItems = async (
  meals: readonly z.output<typeof calendarMealRead>[],
): Promise<RawCalendarItem[]> => {
  return meals.map((meal) => ({
    kind: "meal",
    id: meal.id,
    title: meal.displayName,
    name: meal.name,
    startDate: meal[calendarSources.meal.dates[0]],
    endDateExclusive: shiftPlainDate(meal[calendarSources.meal.dates[0]], 1),
    interaction: "move" as const,
    sortOrder: meal.sortOrder,
    source: rawCalendarMealSource.parse(meal),
    displayImages: [],
    mealTotals: { cost: meal.totals.cost, kcal: meal.totals.nutrition.kcal },
  }));
};

const mapTaskItems = (
  values: readonly z.output<typeof calendarTaskRead>[],
): RawCalendarItem[] =>
  values.flatMap((value) => {
    const startDate = value.due?.start ?? value.due?.end;
    const endDate = effectiveTaskDueDate(value) ?? undefined;
    return startDate && endDate
      ? [
          {
            kind: "task" as const,
            id: value.id,
            title: value.name,
            startDate,
            endDateExclusive: shiftPlainDate(endDate, 1),
            interaction: "move" as const,
            due: value.due,
            status: value.status,
            source: rawCalendarTaskSource.parse(value),
            projectId: value.projectId,
            projectName: value.projectName,
            assignedProjectName:
              value.fieldResolutions?.projectId?.mode === "explicit"
                ? value.projectName
                : null,
            subjectProductId: value.subjectProductId,
            subjectProductName: value.subjectProductName,
            displayImages: [],
          },
        ]
      : [];
  });

const mapExpenseItems = (
  values: readonly z.output<typeof calendarExpenseRead>[],
): RawCalendarItem[] =>
  values.flatMap((value) =>
    value.date
      ? [
          {
            kind: "expense" as const,
            id: value.id,
            title: value.name,
            startDate: value.date,
            endDateExclusive: shiftPlainDate(value.date, 1),
            interaction: value.future
              ? ("move" as const)
              : ("read-only" as const),
            future: value.future,
            cost: value.cost,
            source: rawCalendarExpenseSource.parse(value),
            projectId: value.projectId,
            projectName: value.projectName,
            productId: value.productId,
            productName: value.productName,
            displayImages: [],
          },
        ]
      : [],
  );

const mapProjectItems = async (
  rows: Awaited<ReturnType<typeof loadCalendarProjects>>,
  projectDates: Awaited<ReturnType<typeof loadProjectDateWindows>> | null,
  input: CalendarRangeInput,
): Promise<RawCalendarItem[]> => {
  const selected = rows.flatMap((row) => {
    const window = projectDates?.dateWindows.get(row.id);
    const firstDate = window?.effectiveStart ?? window?.effectiveEnd;
    const lastDate = window?.effectiveEnd ?? window?.effectiveStart;
    const inverted = firstDate && lastDate && firstDate > lastDate;
    const startDate = inverted ? lastDate : firstDate;
    const endDate = inverted ? firstDate : lastDate;
    const outsideRange =
      !startDate ||
      !endDate ||
      startDate >= input.endDateExclusive ||
      endDate < input.startDate;
    return outsideRange
      ? []
      : [
          {
            kind: "project" as const,
            displayImages: [],
            id: parseShortcodeFor("project", row.shortcode),
            title: row.name,
            emoji: row.emoji ?? null,
            taskProgress: row.taskProgress ?? null,
            startDate,
            endDateExclusive: shiftPlainDate(endDate, 1),
            interaction: "read-only" as const,
            status: row.status,
            source: {
              id: parseShortcodeFor("project", row.shortcode),
              kind: row.kind,
            },
          },
        ];
  });

  return selected.map((item) => ({
    ...item,
    source: rawCalendarProjectSource.parse(item.source),
  }));
};

/** What ordering reads, from a rich or a compact item. */
type CalendarSortFacts = CalendarItemKeyFacts & {
  title: string;
  allDay?: boolean;
  startAt?: string | null;
};

/** A rich meal's slot, from its source envelope. */
const richMealType = (item: CalendarItem): MealType | null =>
  item.kind === "meal" ? fieldValueOf(item.source.fields.mealType) : null;

/**
 * One order for every calendar read: by start day, then the kind's section,
 * meal slots in clock order (`mealTypeValues`), Google events all-day first
 * and then by start time, then title, then occurrence identity for ties.
 */
const sortCalendarItems = <T extends CalendarSortFacts>(
  items: T[],
  mealTypeOf: (item: T) => MealType | null,
) =>
  items.sort(
    (a, b) =>
      a.startDate.localeCompare(b.startDate) ||
      CALENDAR_KIND_SPECS[a.kind].sectionOrder -
        CALENDAR_KIND_SPECS[b.kind].sectionOrder ||
      (a.kind === "meal" && b.kind === "meal"
        ? mealTypeRank(mealTypeOf(a)) - mealTypeRank(mealTypeOf(b))
        : 0) ||
      (a.kind === "event" && b.kind === "event"
        ? a.allDay !== b.allDay
          ? a.allDay
            ? -1
            : 1
          : (a.startAt ?? "").localeCompare(b.startAt ?? "")
        : 0) ||
      a.title.localeCompare(b.title) ||
      // Source reads return rows in storage order; keep ties stable.
      calendarItemKey(a).localeCompare(calendarItemKey(b)),
  );

/**
 * The day late items roll forward to: `rollForwardTo` when the window holds
 * it. Outside the window nothing rolls, and every item stays on its own date.
 */
const rollForwardDay = (input: CalendarRangeInput): string | null =>
  input.rollForwardTo !== undefined &&
  input.rollForwardTo >= input.startDate &&
  input.rollForwardTo < input.endDateExclusive
    ? input.rollForwardTo
    : null;

/** What day bucketing reads, from a rich or a compact item. */
type CalendarDayFacts = CalendarItemKeyFacts &
  CalendarItemLateFacts & {
    cost?: number | null;
    ledgerAmount?: number;
    allDay?: boolean;
  };

/** One day's figures while bucketing, before a read picks its own shape. */
type CalendarDayBucket = CalendarDayTotals & {
  mealKcal: MeasureEstimate;
  itemIds: string[];
  itemCount: number;
  busyCount: number;
};

/**
 * Buckets items on the days they show, the single definition behind
 * `calendar.range` day summaries and `calendar.overview` days. A late item is
 * the day's business on the roll-forward day and nowhere else; every other
 * item covers the days of its span inside the window. `itemIds` lists keys
 * only when asked: the overview counts instead.
 */
function bucketCalendarDays<T extends CalendarDayFacts>(
  input: CalendarRangeInput,
  items: readonly T[],
  meal: (item: T) => { mealType: MealType | null; kcal?: MeasureEstimate },
  options: { itemIds: boolean },
) {
  const days: Record<string, CalendarDayBucket> = {};
  const mealKcalByDay: Record<string, MeasureEstimate[]> = {};
  for (
    let day = input.startDate;
    day < input.endDateExclusive;
    day = shiftPlainDate(day, 1)
  ) {
    days[day] = {
      actualSpend: 0,
      plannedSpend: 0,
      mealKcal: NO_MEALS,
      taskCount: 0,
      openTaskCount: 0,
      mealCount: 0,
      dinnerCount: 0,
      unslottedMealCount: 0,
      itemIds: [],
      itemCount: 0,
      busyCount: 0,
    };
    mealKcalByDay[day] = [];
  }
  const rollTo = rollForwardDay(input);
  const rolled: string[] = [];
  const placed = new Set<string>();
  for (const item of items) {
    const key = calendarItemKey(item);
    const late = rollTo !== null && calendarItemLateDays(item, rollTo) !== null;
    if (late) rolled.push(key);
    const firstDay = late
      ? rollTo
      : item.startDate < input.startDate
        ? input.startDate
        : item.startDate;
    const lastExclusive = late
      ? shiftPlainDate(rollTo, 1)
      : item.endDateExclusive > input.endDateExclusive
        ? input.endDateExclusive
        : item.endDateExclusive;
    // Busy counts a record once, on the day it shows first; meals and
    // all-day events never count, and a span never counts while it continues.
    const busyDay =
      item.kind === "meal" || (item.kind === "event" && item.allDay)
        ? null
        : late
          ? rollTo
          : item.startDate;
    const slot = item.kind === "meal" ? meal(item) : null;
    for (
      let day = firstDay;
      day < lastExclusive;
      day = shiftPlainDate(day, 1)
    ) {
      const summary = days[day];
      if (!summary) continue;
      placed.add(key);
      if (options.itemIds) summary.itemIds.push(key);
      summary.itemCount += 1;
      if (day === busyDay) summary.busyCount += 1;
      if (slot) {
        if (slot.kcal) mealKcalByDay[day]?.push(slot.kcal);
        summary.mealCount += 1;
        if (slot.mealType === "dinner") summary.dinnerCount += 1;
        else if (slot.mealType === null) summary.unslottedMealCount += 1;
      } else if (item.kind === "task") {
        summary.taskCount += 1;
        if (item.status !== "done") summary.openTaskCount += 1;
      } else if (item.kind === "expense") {
        if (item.future) summary.plannedSpend += item.cost ?? 0;
        else summary.actualSpend += item.cost ?? 0;
      } else if (item.kind === "purchase")
        summary.actualSpend += item.ledgerAmount ?? 0;
    }
  }
  for (const [day, kcal] of Object.entries(mealKcalByDay)) {
    const summary = days[day];
    if (summary && kcal.length) summary.mealKcal = aggregateEstimates(kcal);
  }
  return { days, rolled, placed };
}

/** The rich read's day summaries, exactly as `calendar.range` has sent them. */
const summarizeCalendarDays = (
  input: CalendarRangeInput,
  items: readonly CalendarItem[],
) => {
  const { days, rolled } = bucketCalendarDays(
    input,
    items,
    (item) => ({
      mealType: richMealType(item),
      kcal: item.kind === "meal" ? item.mealTotals.kcal : undefined,
    }),
    { itemIds: true },
  );
  const summaries: Record<string, CalendarDaySummary> = {};
  for (const [day, bucket] of Object.entries(days))
    summaries[day] = {
      actualSpend: bucket.actualSpend,
      plannedSpend: bucket.plannedSpend,
      mealKcal: bucket.mealKcal,
      taskCount: bucket.taskCount,
      openTaskCount: bucket.openTaskCount,
      mealCount: bucket.mealCount,
      dinnerCount: bucket.dinnerCount,
      unslottedMealCount: bucket.unslottedMealCount,
      itemIds: bucket.itemIds,
    };
  return { days: summaries, rolled };
};

/** The figures a spending line's beneficiary envelopes attribute to members. */
type SpendingParty = NonNullable<
  Extract<CalendarItem, { kind: "expense" }>["spendingContext"]
>["parties"][number];
type BeneficiarySource = z.output<typeof calendarBeneficiarySource>;

/**
 * The members an event's spending lines name, recorded or inherited. A party
 * is inherited only when every line that names it inherits it.
 */
const spendingParties = (
  codes: readonly string[],
  beneficiarySources: ReadonlyMap<string, BeneficiarySource>,
): SpendingParty[] => {
  const parties = new Map<string, SpendingParty>();
  for (const code of codes) {
    const source = beneficiarySources.get(code);
    const resolved = source
      ? (fieldValueOf(source.fields.effectiveBeneficiaries) ?? []).flatMap(
          (portion) =>
            portion.partyId && portion.partyName
              ? [
                  {
                    id: portion.partyId,
                    name: portion.partyName,
                    inherited: portion.basis !== "recorded",
                  },
                ]
              : [],
        )
      : [];
    for (const party of resolved)
      parties.set(party.id, {
        ...party,
        inherited:
          party.inherited && (parties.get(party.id)?.inherited ?? true),
      });
  }
  return [...parties.values()].sort((a, b) => a.name.localeCompare(b.name));
};

/** What member attribution reads, from a rich or a compact item. */
type CalendarMemberFacts = {
  kind: CalendarItemKind;
  id: string;
  /** Standalone expenses only: the parties the line names. */
  partyIds?: readonly string[];
  /** Purchases, shipments and purchase-backed expenses: who bought it. */
  purchaserId?: string | null;
  /** Whether an expense belongs to a purchase (purchaser decides, not beneficiaries). */
  hasPurchase?: boolean;
  /** Outings and Google events: their members. */
  memberIds?: readonly string[];
};

type CalendarMemberLookup = {
  household: readonly string[];
  taskAssignees: ReadonlyMap<string, string>;
  mealMembers: ReadonlyMap<string, string[]>;
  projectMembers: ReadonlyMap<string, string[]>;
};

/**
 * Who a record belongs to for the member filter, one rule for every read:
 * meals by the people who ate, tasks by assignee, projects by assignee,
 * purchases, shipments and purchase-backed expenses by who bought them
 * (Shared when unknown), standalone expenses by their named parties, outings
 * and Google events by their members. Plantings belong to the household.
 */
const calendarMemberIds = (
  item: CalendarMemberFacts,
  lookup: CalendarMemberLookup,
): readonly string[] => {
  switch (item.kind) {
    case "meal":
      return lookup.mealMembers.get(item.id) ?? [];
    case "task": {
      const assignee = lookup.taskAssignees.get(item.id);
      return assignee ? [assignee] : [];
    }
    case "project":
      return lookup.projectMembers.get(item.id) ?? [];
    case "planting":
      return [];
    case "purchase":
    case "shipment":
      return item.purchaserId ? [item.purchaserId] : [];
    case "expense":
      return item.hasPurchase
        ? item.purchaserId
          ? [item.purchaserId]
          : []
        : (item.partyIds ?? []);
    // Google events never come from the entity read (see
    // `loadCalendarEventItems`); the case keeps the switch exhaustive.
    case "outing":
    case "event":
      return item.memberIds ?? [];
  }
};

/** Keeps the items the read's member filter selects. */
const filterCalendarMembers = <T>(
  items: readonly T[],
  input: CalendarRangeInput,
  lookup: CalendarMemberLookup,
  facts: (item: T) => CalendarMemberFacts,
): T[] =>
  items.filter((item) =>
    matchesCalendarMembers(
      calendarMemberIds(facts(item), lookup),
      lookup.household,
      input.members,
      input.membersExclude,
    ),
  );

/** Lines, category allocations and beneficiary envelopes of the range's spending lines. */
const loadSpendingContext = async (
  db: Database,
  codes: readonly string[],
  contexts: ReadonlyMap<ShortcodeEntity, PageFieldReadContexts>,
) => {
  const spendingRows = codes.length
    ? await getDb(db)
        .select({
          shortcode: expense.shortcode,
          name: expense.name,
          expenseId: expense.id,
          cost: expenseCostDollarsSql(),
          projectName: project.name,
          productName: product.name,
          productCategoryShortcode: productCategory.shortcode,
          productCategoryName: productCategory.name,
          productCategoryEmoji: productCategory.emoji,
        })
        .from(expense)
        .leftJoin(
          project,
          and(eq(project.id, expense.projectId), notDeleted(project)),
        )
        .leftJoin(
          product,
          and(eq(product.id, expense.productId), notDeleted(product)),
        )
        .leftJoin(
          productCategory,
          and(
            eq(productCategory.id, product.categoryId),
            notDeleted(productCategory),
          ),
        )
        .where(and(inArray(expense.shortcode, [...codes]), notDeleted(expense)))
    : [];
  const [allocations, beneficiaries] = await Promise.all([
    spendingRows.length
      ? loadExpenseSpendingAllocations(
          db,
          spendingRows.map((row) => row.expenseId),
        )
      : new Map<ExpenseId, ExpenseSpendingAllocationRow[]>(),
    loadBeneficiarySources(db, spendingRows, contexts),
  ]);
  const allocatedCategoryIds = [
    ...new Set(
      [...allocations.values()].flatMap((rows) =>
        rows.flatMap((row) =>
          row.spendingCategoryId ? [row.spendingCategoryId] : [],
        ),
      ),
    ),
  ];
  const spendingCategoryEmoji = new Map(
    (allocatedCategoryIds.length
      ? await getDb(db)
          .select({ id: spendingCategory.id, emoji: spendingCategory.emoji })
          .from(spendingCategory)
          .where(inArray(spendingCategory.id, allocatedCategoryIds))
      : []
    ).map((row) => [row.id, row.emoji]),
  );
  const spendingByLine = new Map<string, typeof spendingRows>();
  for (const row of spendingRows) {
    const rows = spendingByLine.get(row.shortcode) ?? [];
    rows.push(row);
    spendingByLine.set(row.shortcode, rows);
  }
  return {
    spendingByLine,
    allocations,
    spendingCategoryEmoji,
    beneficiarySources: beneficiaries,
  };
};

/** Each spending line's beneficiary envelope, by line shortcode. */
const loadBeneficiarySources = async (
  db: Database,
  rows: readonly { shortcode: string; name: string }[],
  contexts?: ReadonlyMap<ShortcodeEntity, PageFieldReadContexts>,
): Promise<Map<string, BeneficiarySource>> => {
  const sources = await publicFieldEnvelopeBatch({
    db,
    contexts,
    reads: rows.map((row) => ({
      entity: "expense" as const,
      schema: calendarBeneficiarySource,
      row: { id: row.shortcode, name: row.name, effectiveBeneficiaries: null },
    })),
  });
  return new Map(
    rows.flatMap((row, index) => {
      const source = sources[index];
      return source ? [[row.shortcode, source] as const] : [];
    }),
  );
};

/** Live spending lines among `codes`, as member attribution needs them. */
const loadSpendingLineNames = async (db: Database, codes: readonly string[]) =>
  codes.length
    ? getDb(db)
        .select({ shortcode: expense.shortcode, name: expense.name })
        .from(expense)
        .where(and(inArray(expense.shortcode, [...codes]), notDeleted(expense)))
    : [];

const loadHouseholdMemberShortcodes = async (
  db: Database,
): Promise<string[]> => {
  const rows = await getDb(db)
    .select({ shortcode: ledgerParty.shortcode })
    .from(ledgerParty)
    .where(and(notDeleted(ledgerParty), eq(ledgerParty.kind, "member")));
  return rows.map((row) => row.shortcode);
};

const loadMealMemberShortcodes = async (
  db: Database,
  mealShortcodes: readonly string[],
): Promise<Map<string, string[]>> => {
  const out = new Map<string, string[]>();
  const unique = [...new Set(mealShortcodes)];
  if (unique.length === 0) return out;
  const q = getDb(db);
  const [foodRows, portionRows] = await Promise.all([
    q
      .select({
        mealCode: meal.shortcode,
        partyCode: ledgerParty.shortcode,
      })
      .from(mealFoodEntry)
      .innerJoin(meal, and(eq(meal.id, mealFoodEntry.mealId), notDeleted(meal)))
      .innerJoin(
        ledgerParty,
        and(
          eq(ledgerParty.id, mealFoodEntry.ledgerPartyId),
          notDeleted(ledgerParty),
          eq(ledgerParty.kind, "member"),
        ),
      )
      .where(inArray(meal.shortcode, unique)),
    q
      .select({
        mealCode: meal.shortcode,
        partyCode: ledgerParty.shortcode,
      })
      .from(mealRecipePortion)
      .innerJoin(
        meal,
        and(eq(meal.id, mealRecipePortion.mealId), notDeleted(meal)),
      )
      .innerJoin(
        ledgerParty,
        and(
          eq(ledgerParty.id, mealRecipePortion.ledgerPartyId),
          notDeleted(ledgerParty),
          eq(ledgerParty.kind, "member"),
        ),
      )
      .where(inArray(meal.shortcode, unique)),
  ]);
  for (const row of [...foodRows, ...portionRows]) {
    const list = out.get(row.mealCode) ?? [];
    if (!list.includes(row.partyCode)) list.push(row.partyCode);
    out.set(row.mealCode, list);
  }
  return out;
};

const loadProjectAssigneeShortcodes = async (
  db: Database,
  projectShortcodes: readonly string[],
): Promise<Map<string, string[]>> => {
  const out = new Map<string, string[]>();
  const unique = [...new Set(projectShortcodes)];
  if (unique.length === 0) return out;
  const read = await projectScaffold.get(db, unique, ["id", "assigneeId"]);
  for (const row of read.data) {
    const id = typeof row.id === "string" ? row.id : null;
    const assigneeId =
      typeof row.assigneeId === "string" ? row.assigneeId : null;
    if (id && assigneeId) out.set(id, [assigneeId]);
  }
  return out;
};

const hasMemberFilter = (input: CalendarRangeInput) =>
  Boolean(input.members?.length || input.membersExclude?.length);

/** Active `orders: "mine"` member, or null when everyone shows (including when
 * a member filter replaces `orders` or the login has no linked member). */
const effectiveOrderMember = (
  input: CalendarRangeInput,
  member?: LedgerPartyShortcode | null,
): LedgerPartyShortcode | null =>
  !hasMemberFilter(input) && input.orders === "mine" ? (member ?? null) : null;

type CalendarReadOptions = {
  /** Late cohorts contain only tasks and planned expenses. */
  lateOnly?: boolean;
  page?: CalendarPage;
  /** Stops the read between stages once the caller has gone. */
  signal?: AbortSignal;
  /** Signed-in member shortcode, used only when `orders: "mine"` is active. */
  member?: LedgerPartyShortcode | null;
};

/**
 * Every source's records in the window before any hydration: the stage the
 * rich and compact reads share, so both select exactly the same records.
 * Omitted `kinds` means every kind, less any `kindsExclude`. A narrowed
 * request skips whole reads rather than filtering after the fact — the ICS
 * feed asks for meals + tasks (or, for the garden feed, plantings), and the
 * project branch it drops is a whole-tree date fold it would otherwise pay
 * for on every poll.
 */
async function loadCalendarSources<
  M extends z.ZodObject,
  T extends z.ZodObject,
  E extends z.ZodObject,
>(
  db: Database,
  input: CalendarRangeInput,
  reads: { meal: SourceRead<M>; task: SourceRead<T>; expense: SourceRead<E> },
  options: CalendarReadOptions,
) {
  const { page, signal } = options;
  signal?.throwIfAborted();
  const mineMember = effectiveOrderMember(input, options.member);
  const endInclusive = shiftPlainDate(input.endDateExclusive, -1);
  const wants = (kind: CalendarSourceKind) =>
    calendarSourceMatches(kind, input);
  const [
    mealPage,
    taskPage,
    expensePage,
    purchasePage,
    projectRows,
    plantingRows,
    shipmentItems,
    outingPage,
    projectDates,
  ] = await Promise.all([
    loadCalendarMeals(db, input, endInclusive, reads.meal, page),
    loadCalendarTasks(db, input, endInclusive, reads.task, page),
    loadCalendarExpenses(db, input, endInclusive, reads.expense, mineMember),
    options.lateOnly
      ? Promise.resolve({
          items: [] as RawCalendarItem[],
          partiesByCode: new Map<string, LedgerPartyShortcode | null>(),
        })
      : loadCalendarPurchaseItems(db, input, mineMember),
    loadCalendarProjects(db, input),
    calendarSourceWhere(db, input, "planting").then((condition) =>
      loadCalendarPlantings(db, input, endInclusive, condition, page),
    ),
    wants("shipment")
      ? (Object.values(input.filters?.shipment ?? {}).some(
          (value) => value !== undefined,
        )
          ? calendarSourceWhere(db, input, "shipment")
          : Promise.resolve(undefined)
        ).then((baseCondition) => {
          const mineCondition = mineMember
            ? isMineSql("shipment", sql`${shipment.id}`, mineMember)
            : undefined;
          const condition =
            baseCondition && mineCondition
              ? and(baseCondition, mineCondition)
              : (baseCondition ?? mineCondition);
          return loadCalendarShipmentItems(db, input, endInclusive, condition);
        })
      : Promise.resolve([]),
    wants("outing")
      ? calendarSourceWhere(db, input, "outing").then((condition) =>
          loadCalendarOutingItems(db, input, endInclusive, condition, page),
        )
      : Promise.resolve({ items: [], hasMore: false }),
    // The date fold stays WHOLE-TREE on purpose. `aggregateSubtreeDates`
    // folds a parent's window up from its descendants, so scoping the fold to
    // the filtered set would make a filtered-in parent lose the window its
    // filtered-out children contribute. Only the emitted rows narrow.
    //
    // `loadProjectDateWindows`, not `loadProjectSubtreeRollups`: the calendar
    // reads `.dateWindows` and nothing else, and the rollup variant
    // additionally runs two spend/task aggregates whose results are discarded.
    wants("project") ? loadProjectDateWindows(db) : null,
  ]);
  return {
    mealPage,
    taskPage,
    expensePage,
    purchaseItems: purchasePage.items,
    purchasePartiesByCode: purchasePage.partiesByCode,
    projectItems: await mapProjectItems(projectRows, projectDates, input),
    plantingItems: mapPlantingItems(plantingRows, input),
    shipmentItems,
    outingItems: outingPage.items,
    hasMore:
      mealPage.hasMore ||
      taskPage.hasMore ||
      outingPage.hasMore ||
      (page !== undefined && plantingRows.length === page.limit),
  };
}

/** What the member filter looks up, read only when the filter is on. */
const loadMemberLookup = async (
  db: Database,
  input: CalendarRangeInput,
  scope: {
    mealIds: readonly string[];
    projectIds: readonly string[];
    taskAssignees: ReadonlyMap<string, string>;
  },
): Promise<CalendarMemberLookup | null> => {
  if (!hasMemberFilter(input)) return null;
  const [household, mealMembers, projectMembers] = await Promise.all([
    loadHouseholdMemberShortcodes(db),
    loadMealMemberShortcodes(db, scope.mealIds),
    loadProjectAssigneeShortcodes(db, scope.projectIds),
  ]);
  return {
    household,
    taskAssignees: scope.taskAssignees,
    mealMembers,
    projectMembers,
  };
};

const taskAssigneesOf = (
  rows: readonly { id: string; assigneeId?: string | null }[],
) =>
  new Map(
    rows.flatMap((row) =>
      row.assigneeId ? [[row.id, row.assigneeId] as const] : [],
    ),
  );

/**
 * One bounded read for the unified planning calendar. Date-only comparisons
 * stay as YYYY-MM-DD strings; ReUI Date conversion is a client boundary.
 */
async function getCalendarItems(
  db: Database,
  input: CalendarRangeInput,
  options: CalendarReadOptions = {},
): Promise<{ items: CalendarItem[]; hasMore: boolean }> {
  const {
    mealPage,
    taskPage,
    expensePage,
    purchaseItems,
    purchasePartiesByCode,
    projectItems,
    plantingItems,
    shipmentItems,
    outingItems,
    hasMore,
  } = await loadCalendarSources(
    db,
    input,
    {
      meal: { schema: calendarMealRead, fieldReads: true },
      task: { schema: calendarTaskRead, fieldReads: true },
      expense: { schema: calendarExpenseRead, fieldReads: true },
    },
    options,
  );
  options.signal?.throwIfAborted();
  const mealItems = await mapMealItems(mealPage.rows);
  const items = [
    ...mealItems,
    ...mapTaskItems(taskPage.rows),
    ...mapExpenseItems(expensePage.rows),
    ...purchaseItems,
    ...projectItems,
    ...plantingItems,
    ...shipmentItems,
    ...outingItems,
  ];
  const spendingLineCodes = [
    ...new Set(
      items.flatMap((item) =>
        item.kind === "expense"
          ? [item.id]
          : item.kind === "purchase"
            ? item.lines.map((line) => line.id)
            : [],
      ),
    ),
  ];
  // The source reads above already loaded these rows' field facts.
  const contexts = new Map<ShortcodeEntity, PageFieldReadContexts>(
    (
      [
        ["meal", mealPage.fieldReads],
        ["task", taskPage.fieldReads],
        ["expense", expensePage.fieldReads],
      ] as const
    ).flatMap(([kind, reads]) => (reads ? [[kind, reads] as const] : [])),
  );
  const productCoverRefs = [
    ...new Set(
      items.flatMap((item) =>
        item.kind === "purchase"
          ? item.lines.flatMap((line) =>
              line.productId ? [line.productId] : [],
            )
          : [],
      ),
    ),
  ].map((entityId) => ({ entityKind: "product" as const, entityId }));
  const carrierCoverRefs = [
    ...new Set(
      items.flatMap((item) =>
        item.kind === "shipment" && item.carrierId ? [item.carrierId] : [],
      ),
    ),
  ].map((entityId) => ({ entityKind: "vendor" as const, entityId }));
  // The cover query is the range's slowest statement; spending reads run beside it.
  const [
    { spendingByLine, allocations, spendingCategoryEmoji, beneficiarySources },
    covers,
    memberLookup,
  ] = await Promise.all([
    loadSpendingContext(db, spendingLineCodes, contexts),
    resolvePublicEntityDisplayCovers(db, [
      ...items.map((item) => ({ entityKind: item.kind, entityId: item.id })),
      ...productCoverRefs,
      ...carrierCoverRefs,
    ]),
    loadMemberLookup(db, input, {
      mealIds: mealItems.map((item) => item.id),
      projectIds: projectItems.map((item) => item.id),
      taskAssignees: taskAssigneesOf(taskPage.rows),
    }),
  ]);
  options.signal?.throwIfAborted();
  const sourceSchemas = {
    meal: calendarMealSource,
    task: calendarTaskSource,
    expense: calendarExpenseSource,
    purchase: calendarPurchaseSource,
    project: calendarProjectSource,
    planting: calendarPlantingSource,
    shipment: calendarShipmentSource,
    outing: calendarOutingSource,
  };
  const sources = await publicFieldEnvelopeBatch({
    db,
    contexts,
    reads: items.map((item) => {
      // Calendar readers show one thumbnail, so the list carries only the cover.
      const cover = covers.get(entityRefKey(item.kind, item.id));
      return {
        entity: item.kind,
        schema: sourceSchemas[item.kind],
        row: {
          ...("source" in item ? item.source : undefined),
          id: item.id,
          displayImages: cover ? [cover] : [],
        },
      };
    }),
  });
  const hydrated = items.map((item, index) => {
    const rows = (
      item.kind === "expense"
        ? [item.id]
        : item.kind === "purchase"
          ? item.lines.map((line) => line.id)
          : []
    ).flatMap((code) => spendingByLine.get(code) ?? []);
    const parties = spendingParties(
      rows.map((row) => row.shortcode),
      beneficiarySources,
    );
    // SAFETY: `sources[index]` was built from this item by its kind's schema,
    // and the range operation validates the assembled items at its output.
    return {
      ...item,
      ...(item.kind === "shipment" && {
        carrierImage: item.carrierId
          ? (covers.get(entityRefKey("vendor", item.carrierId)) ?? null)
          : null,
      }),
      ...(item.kind === "purchase" && {
        lines: item.lines.map((line) => ({
          ...line,
          productName:
            line.productName ??
            spendingByLine.get(line.id)?.[0]?.productName ??
            null,
          productImage: line.productId
            ? (covers.get(entityRefKey("product", line.productId)) ?? null)
            : null,
        })),
      }),
      source: sources[index],
      ...((item.kind === "expense" || item.kind === "purchase") && {
        spendingContext: {
          beneficiarySources: [
            ...new Set(rows.map((row) => row.shortcode)),
          ].flatMap((code) => {
            const source = beneficiarySources.get(code);
            return source ? [source] : [];
          }),
          projectNames: [
            ...new Set(
              rows.flatMap((row) => (row.projectName ? [row.projectName] : [])),
            ),
          ].sort(),
          spendingCategories: categoryShares(
            rows.flatMap((row) =>
              (allocations.get(row.expenseId) ?? []).flatMap((allocation) =>
                allocation.spendingCategoryShortcode &&
                allocation.spendingCategoryName &&
                allocation.spendingCategoryId
                  ? [
                      {
                        id: allocation.spendingCategoryShortcode,
                        name: allocation.spendingCategoryName,
                        emoji:
                          spendingCategoryEmoji.get(
                            allocation.spendingCategoryId,
                          ) ?? null,
                        amount: allocation.amount,
                        ...(allocation.suggested && { suggested: true }),
                      },
                    ]
                  : [],
              ),
            ),
          ),
          productCategories: categoryShares(
            rows.flatMap((row) =>
              row.productCategoryShortcode && row.productCategoryName
                ? [
                    {
                      id: row.productCategoryShortcode,
                      name: row.productCategoryName,
                      emoji: row.productCategoryEmoji,
                      amount: row.cost,
                    },
                  ]
                : [],
            ),
          ).map(({ count, ...share }) => ({ ...share, lineCount: count })),
          parties,
        },
      }),
    } as CalendarItem;
  });
  const filtered = memberLookup
    ? filterCalendarMembers(hydrated, input, memberLookup, (item) =>
        richMemberFacts(
          item,
          expensePage.attributionByCode,
          purchasePartiesByCode,
        ),
      )
    : hydrated;
  return { items: sortCalendarItems(filtered, richMealType), hasMore };
}

const richMemberFacts = (
  item: CalendarItem,
  expenseAttribution: ReadonlyMap<string, ExpenseOrderAttribution>,
  purchaseParties: ReadonlyMap<string, LedgerPartyShortcode | null>,
): CalendarMemberFacts => {
  switch (item.kind) {
    case "expense": {
      const order = expenseAttribution.get(item.id);
      return {
        kind: item.kind,
        id: item.id,
        hasPurchase: order?.hasPurchase ?? false,
        purchaserId: order?.purchaserId ?? null,
        partyIds: (item.spendingContext?.parties ?? []).map(
          (party) => party.id,
        ),
      };
    }
    case "purchase":
      return {
        kind: item.kind,
        id: item.id,
        purchaserId: purchaseParties.get(item.id) ?? null,
      };
    case "shipment":
      return {
        kind: item.kind,
        id: item.id,
        purchaserId: item.purchaser?.id ?? null,
      };
    case "outing":
    case "event":
      return { kind: item.kind, id: item.id, memberIds: item.memberIds };
    default:
      return { kind: item.kind, id: item.id };
  }
};

/** A meal as the overview counts it: its slot, never its totals or recipes. */
type CompactMealItem = {
  kind: "meal";
  id: string;
  title: string;
  startDate: string;
  endDateExclusive: string;
  mealType: MealType | null;
};

/**
 * The overview's working item: the compact item plus what member attribution
 * reads and never sends, a purchaser and whether an expense belongs to a
 * purchase.
 */
type CompactCalendarItem = (CalendarOverviewItem | CompactMealItem) & {
  purchaserId?: string | null;
  hasPurchase?: boolean;
  memberIds?: readonly string[];
};

const compactMealType = (item: CompactCalendarItem): MealType | null =>
  item.kind === "meal" ? item.mealType : null;

/**
 * The same records as {@link getCalendarItems}, attributed to members by the
 * same rules, without covers, source field envelopes, recipe and nutrition
 * totals, purchase line detail or spending categories. Beneficiaries load
 * only for standalone expenses when the member filter needs them.
 */
async function getCompactCalendarItems(
  db: Database,
  input: CalendarRangeInput,
  options: CalendarReadOptions = {},
): Promise<{ items: CompactCalendarItem[] }> {
  const sources = await loadCalendarSources(
    db,
    input,
    {
      meal: { schema: compactMealRead, fieldReads: false },
      task: {
        schema: hasMemberFilter(input)
          ? compactTaskRead
          : compactTaskUnassignedRead,
        fieldReads: false,
      },
      expense: { schema: compactExpenseRead, fieldReads: false },
    },
    options,
  );
  options.signal?.throwIfAborted();
  const items: CompactCalendarItem[] = [
    ...sources.mealPage.rows.map((row): CompactCalendarItem => ({
      kind: "meal",
      id: row.id,
      title: row.displayName,
      startDate: row.date,
      endDateExclusive: shiftPlainDate(row.date, 1),
      mealType: row.mealType,
    })),
    ...sources.taskPage.rows.flatMap((row): CompactCalendarItem[] => {
      const startDate = row.due?.start ?? row.due?.end;
      const endDate = effectiveTaskDueDate(row) ?? undefined;
      return startDate && endDate
        ? [
            {
              kind: "task",
              id: row.id,
              title: row.name,
              startDate,
              endDateExclusive: shiftPlainDate(endDate, 1),
              status: row.status,
            },
          ]
        : [];
    }),
    ...sources.expensePage.rows.flatMap((row): CompactCalendarItem[] => {
      const order = sources.expensePage.attributionByCode.get(row.id);
      return row.date
        ? [
            {
              kind: "expense",
              id: row.id,
              title: row.name,
              startDate: row.date,
              endDateExclusive: shiftPlainDate(row.date, 1),
              future: row.future,
              cost: row.cost,
              hasPurchase: order?.hasPurchase ?? false,
              purchaserId: order?.purchaserId ?? null,
            },
          ]
        : [];
    }),
    ...[
      ...sources.purchaseItems,
      ...sources.projectItems,
      ...sources.plantingItems,
      ...sources.shipmentItems,
      ...sources.outingItems,
    ].flatMap((item): CompactCalendarItem[] => {
      const base = {
        title: item.title,
        startDate: item.startDate,
        endDateExclusive: item.endDateExclusive,
      };
      switch (item.kind) {
        case "purchase":
          return [
            {
              kind: "purchase",
              id: item.id,
              ...base,
              occurrence: item.occurrence,
              ledgerAmount: item.ledgerAmount,
              purchaserId: sources.purchasePartiesByCode.get(item.id) ?? null,
            },
          ];
        case "project":
          return [{ kind: "project", id: item.id, ...base }];
        case "planting":
          return [
            {
              kind: "planting",
              id: item.id,
              ...base,
              milestone: item.milestone,
            },
          ];
        case "shipment":
          return [
            {
              kind: "shipment",
              id: item.id,
              ...base,
              stage: item.stage,
              purchaserId: item.purchaser?.id ?? null,
            },
          ];
        case "outing":
          return [
            {
              kind: "outing",
              id: item.id,
              ...base,
              outingKind: item.outingKind,
              memberIds: item.memberIds,
            },
          ];
        default:
          return [];
      }
    }),
  ];
  const lookup = await loadMemberLookup(db, input, {
    mealIds: sources.mealPage.rows.map((row) => row.id),
    projectIds: sources.projectItems.map((item) => item.id),
    taskAssignees: taskAssigneesOf(sources.taskPage.rows),
  });
  if (!lookup) return { items: sortCalendarItems(items, compactMealType) };
  const standaloneExpenseCodes = [
    ...new Set(
      items.flatMap((item) =>
        item.kind === "expense" && !item.hasPurchase ? [item.id] : [],
      ),
    ),
  ];
  const lines = await loadSpendingLineNames(db, standaloneExpenseCodes);
  options.signal?.throwIfAborted();
  const beneficiarySources = lines.length
    ? await loadBeneficiarySources(db, lines)
    : new Map<string, BeneficiarySource>();
  const live = new Set(lines.map((line) => line.shortcode));
  const partyIdsOf = (codes: readonly string[]) =>
    spendingParties(
      codes.filter((code) => live.has(code)),
      beneficiarySources,
    ).map((party) => party.id);
  const filtered = filterCalendarMembers(items, input, lookup, (item) =>
    item.kind === "expense"
      ? {
          kind: item.kind,
          id: item.id,
          hasPurchase: item.hasPurchase ?? false,
          purchaserId: item.purchaserId ?? null,
          partyIds: item.hasPurchase ? undefined : partyIdsOf([item.id]),
        }
      : item.kind === "outing"
        ? { kind: item.kind, id: item.id, memberIds: item.memberIds }
        : {
            kind: item.kind,
            id: item.id,
            purchaserId: item.purchaserId ?? null,
          },
  );
  return { items: sortCalendarItems(filtered, compactMealType) };
}

type CategoryShare = {
  id: string;
  name: string;
  emoji: string | null;
  amount: number | null;
  suggested?: true;
};

/** Sum shares per category, largest first; one unpriced share makes the category's amount unknown,
 * and one suggested share marks the category as suggested. */
function categoryShares(shares: readonly CategoryShare[]) {
  const byId = new Map<string, CategoryShare & { count: number }>();
  for (const share of shares) {
    const existing = byId.get(share.id);
    byId.set(share.id, {
      ...share,
      ...(existing?.suggested && { suggested: true }),
      amount: !existing
        ? share.amount
        : existing.amount === null || share.amount === null
          ? null
          : dollars(cents(existing.amount) + cents(share.amount)),
      count: (existing?.count ?? 0) + 1,
    });
  }
  return [...byId.values()].sort(
    (a, b) =>
      Math.abs(b.amount ?? 0) - Math.abs(a.amount ?? 0) ||
      a.name.localeCompare(b.name),
  );
}

/** Visit bounded feed pages under one snapshot; the awaited consumer releases each page. */
export async function visitCalendarFeedItems(
  db: Database,
  input: CalendarRangeInput,
  visit: (items: CalendarItem[]) => Promise<void>,
): Promise<void> {
  // A feed publishes an explicit allowlist; an exclusion could only make it
  // go silently empty, so feeds refuse one rather than apply it.
  if (input.kindsExclude)
    throw new Error("Calendar feed pages do not accept kindsExclude");
  if (
    !input.kinds ||
    input.kinds.some(
      (kind) =>
        kind !== "meal" &&
        kind !== "task" &&
        kind !== "planting" &&
        kind !== "outing",
    )
  )
    throw new Error(
      "Calendar feed pages require meal, task, planting, or outing kinds",
    );
  const limit = 100;
  await withTransactionDatabase(
    db,
    async (snapshotDb) => {
      for (let offset = 0; ; offset += limit) {
        const page = await getCalendarItems(snapshotDb, input, {
          page: { limit, offset },
        });
        await visit(page.items);
        if (!page.hasMore) break;
      }
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/** The most late items from before the window one read rolls forward. */
const ROLL_FORWARD_LIMIT = 50;

/**
 * Open Tasks and planned Expenses that fell due before the window, which the
 * window read cannot see: the newest `ROLL_FORWARD_LIMIT` across both kinds,
 * and how many more there are. They honour the read's kind and source filters;
 * the member filter applies when they are hydrated, so `overflowCount` counts
 * before it.
 *
 * "Planned" is `plannedExpense()`, as in the cash-flow projection, which lands
 * committed Expenses dated before the current month on it as overdue.
 */
const loadLateBeforeWindow = async (
  db: Database,
  input: CalendarRangeInput,
  member?: LedgerPartyShortcode | null,
) => {
  const mineMember = effectiveOrderMember(input, member);
  const [taskCondition, expenseCondition] = await Promise.all([
    calendarSourceMatches("task", input)
      ? calendarSourceWhere(db, input, "task")
      : null,
    calendarSourceMatches("spending", input)
      ? calendarSourceWhere(db, input, "spending")
      : null,
  ]);
  const taskDue = sql<string>`${effectiveTaskDueDateSql()}`;
  const lateTask = taskCondition
    ? and(
        taskCondition,
        notDeleted(task),
        ne(task.status, "done"),
        or(isNotNull(task.dueDate), isNotNull(task.dueEndDate)),
        lt(taskDue, input.startDate),
      )
    : null;
  const expenseDate = expense[calendarSources.spending.dates[0]];
  const lateExpense = expenseCondition
    ? and(
        expenseCondition,
        notDeleted(expense),
        plannedExpense(),
        ...(mineMember
          ? [isMineSql("expense", sql`${expense.id}`, mineMember)]
          : []),
        sql`NOT (coalesce(${expense.cost}, 0) = 0 AND coalesce(${expense.productQuantity}, 0) < 0)`,
        isNotNull(expenseDate),
        lt(expenseDate, input.startDate),
      )
    : null;
  const q = getDb(db);
  const [tasks, taskTotal, expenses, expenseTotal] = await Promise.all([
    lateTask
      ? q
          .select({ code: task.shortcode, date: taskDue })
          .from(task)
          .where(lateTask)
          .orderBy(desc(taskDue), desc(task.id))
          .limit(ROLL_FORWARD_LIMIT)
      : [],
    lateTask ? q.select({ total: count() }).from(task).where(lateTask) : [],
    lateExpense
      ? q
          .select({ code: expense.shortcode, date: expenseDate })
          .from(expense)
          .where(lateExpense)
          .orderBy(desc(expenseDate), desc(expense.id))
          .limit(ROLL_FORWARD_LIMIT)
      : [],
    lateExpense
      ? q.select({ total: count() }).from(expense).where(lateExpense)
      : [],
  ]);
  const newest = [
    ...tasks.map((row) => ({ ...row, kind: "task" as const })),
    ...expenses.flatMap((row) =>
      row.date ? [{ ...row, date: row.date, kind: "expense" as const }] : [],
    ),
  ]
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, ROLL_FORWARD_LIMIT);
  return {
    tasks: newest.filter((row) => row.kind === "task"),
    expenses: newest.filter((row) => row.kind === "expense"),
    overflowCount:
      (taskTotal[0]?.total ?? 0) +
      (expenseTotal[0]?.total ?? 0) -
      newest.length,
  };
};

/**
 * Hydrates the late items from before the window through the ordinary item
 * read, one kind at a time: an `ids` filter on one source leaves the other
 * sources out of that read.
 */
const loadRolledForwardItems = async <
  T extends { kind: CalendarItemKind; future?: boolean },
>(
  db: Database,
  input: CalendarRangeInput,
  read: (
    db: Database,
    input: CalendarRangeInput,
    options: CalendarReadOptions,
  ) => Promise<{ items: T[] }>,
  options: { signal?: AbortSignal; member?: LedgerPartyShortcode | null } = {},
): Promise<{ items: T[]; overflowCount: number }> => {
  const { signal, member } = options;
  const late = await loadLateBeforeWindow(db, input, member);
  signal?.throwIfAborted();
  const oldest = (rows: readonly { date: string }[]) =>
    rows.reduce(
      (first, row) => (row.date < first ? row.date : first),
      shiftPlainDate(input.startDate, -1),
    );
  const before = {
    endDateExclusive: input.startDate,
    members: input.members,
    membersExclude: input.membersExclude,
    orders: input.orders,
  };
  const none: { items: T[] } = { items: [] };
  const [tasks, expenses] = await Promise.all([
    late.tasks.length
      ? read(
          db,
          {
            ...before,
            startDate: oldest(late.tasks),
            kinds: ["task"],
            filters: {
              task: {
                ...input.filters?.task,
                ids: late.tasks.map((row) =>
                  parseShortcodeFor("task", row.code),
                ),
              },
            },
          },
          { signal, member, lateOnly: true },
        )
      : none,
    late.expenses.length
      ? read(
          db,
          {
            ...before,
            startDate: oldest(late.expenses),
            kinds: ["spending"],
            filters: {
              spending: {
                ...input.filters?.spending,
                ids: late.expenses.map((row) =>
                  parseShortcodeFor("expense", row.code),
                ),
              },
            },
          },
          { signal, member, lateOnly: true },
        )
      : none,
  ]);
  return {
    items: [
      ...tasks.items.filter((item) => item.kind === "task"),
      ...expenses.items.filter(
        (item) => item.kind === "expense" && item.future,
      ),
    ],
    overflowCount: late.overflowCount,
  };
};

/** Every planting in the ground during the window, for the season bars. */
const loadPlantingSeasons = async (
  db: Database,
  input: CalendarRangeInput,
  signal?: AbortSignal,
) => {
  if (!calendarSourceMatches("planting", input)) return undefined;
  // A planting belongs to the household, never to one member.
  if (
    hasMemberFilter(input) &&
    !matchesCalendarMembers(
      [],
      await loadHouseholdMemberShortcodes(db),
      input.members,
      input.membersExclude,
    )
  )
    return [];
  signal?.throwIfAborted();
  const condition = await calendarSourceWhere(db, input, "planting");
  signal?.throwIfAborted();
  return mapPlantingSeasons(
    await loadCalendarPlantingSeasons(
      db,
      input,
      shiftPlainDate(input.endDateExclusive, -1),
      condition,
    ),
    input,
  );
};

/**
 * The window's items and day summaries. This read, not `getCalendarItems`,
 * owns roll-forward, planting seasons and read-only Google Calendar events,
 * so the ICS and CalDAV feeds and any caller that omits `rollForwardTo` keep
 * every item on its own date and never republish an imported event.
 */
export async function getCalendarRange(
  db: Database,
  input: CalendarRangeInput,
  options: {
    signal?: AbortSignal;
    today?: string;
    member?: LedgerPartyShortcode | null;
  } = {},
): Promise<CalendarRangeOut> {
  const rollTo = rollForwardDay(input);
  const [window, late, plantingSeasons, events] = await Promise.all([
    getCalendarItems(db, input, options),
    rollTo === null
      ? null
      : loadRolledForwardItems(db, input, getCalendarItems, options),
    loadPlantingSeasons(db, input, options.signal),
    loadCalendarEventItems(db, input, options.signal),
  ]);
  options.signal?.throwIfAborted();
  const items =
    late?.items.length || events.length
      ? sortCalendarItems(
          [...(late?.items ?? []), ...window.items, ...events],
          richMealType,
        )
      : window.items;
  const { days, rolled } = summarizeCalendarDays(input, items);
  return {
    items: withCalendarCards(items, options.today),
    days,
    ...(plantingSeasons && { plantingSeasons }),
    ...(rollTo !== null &&
      late && {
        rollForward: {
          date: rollTo,
          itemIds: rolled,
          overflowCount: late.overflowCount,
        },
      }),
  };
}

/** One read for the two-kind Schedule workbench. The window selects dated
 * records by overlap, while records with no date remain available in its
 * undated lanes. Filters use the same source membership as the date grid. */
export async function getCalendarSchedule(
  db: Database,
  input: CalendarRangeInput,
): Promise<RawCalendarScheduleOut> {
  const endInclusive = shiftPlainDate(input.endDateExclusive, -1);
  const [taskCondition, plantingCondition] = await Promise.all([
    calendarSourceWhere(db, input, "task"),
    calendarSourceWhere(db, input, "planting"),
  ]);
  const wantsTask = calendarSourceMatches("task", input);
  const wantsPlanting = calendarSourceMatches("planting", input);
  const [taskIds, plantingIds] = await Promise.all([
    wantsTask
      ? getDb(db)
          .select({ id: task.id })
          .from(task)
          .where(
            and(
              notDeleted(task),
              or(
                and(isNull(task.dueDate), isNull(task.dueEndDate)),
                and(
                  lte(
                    sql`coalesce(${task.dueDate}, ${task.dueEndDate})`,
                    endInclusive,
                  ),
                  gte(effectiveTaskDueDateSql(), input.startDate),
                ),
              ),
              taskCondition,
            ),
          )
      : [],
    wantsPlanting
      ? loadSchedulePlantingIds(db, input, endInclusive, plantingCondition)
      : [],
  ]);
  const memberFilter = hasMemberFilter(input);
  const [rawTasks, rawPlantings, householdMemberIds] = await Promise.all([
    readTasksByIds(
      db,
      taskIds.map((row) => row.id),
    ),
    readPlantingsByIds(
      db,
      plantingIds.map((row) => parseEntityId("planting", row.id)),
    ),
    memberFilter ? loadHouseholdMemberShortcodes(db) : Promise.resolve([]),
  ]);
  const tasks = memberFilter
    ? rawTasks.filter((row) =>
        matchesCalendarMembers(
          row.assigneeId ? [row.assigneeId] : [],
          householdMemberIds,
          input.members,
          input.membersExclude,
        ),
      )
    : rawTasks;
  const plantings = memberFilter
    ? rawPlantings.filter(() =>
        matchesCalendarMembers(
          [],
          householdMemberIds,
          input.members,
          input.membersExclude,
        ),
      )
    : rawPlantings;
  tasks.sort(
    (a, b) =>
      (a.due?.start ?? a.due?.end ?? "9999-12-31").localeCompare(
        b.due?.start ?? b.due?.end ?? "9999-12-31",
      ) || a.name.localeCompare(b.name),
  );
  plantings.sort(
    (a, b) =>
      (
        a.season?.start ??
        a.plannedTransplantOn ??
        a.transplantedOn ??
        a.season?.end ??
        "9999-12-31"
      ).localeCompare(
        b.season?.start ??
          b.plannedTransplantOn ??
          b.transplantedOn ??
          b.season?.end ??
          "9999-12-31",
      ) || a.displayName.localeCompare(b.displayName),
  );
  return { tasks, plantings };
}

// --- Web-only compact views ---------------------------------------------------

/** A Google event as a long period draws it. */
const compactEvent = (item: CalendarEventItem): CompactCalendarItem => ({
  kind: "event",
  id: item.id,
  title: item.title,
  startDate: item.startDate,
  endDateExclusive: item.endDateExclusive,
  allDay: item.allDay,
  recurring: item.recurring,
  startAt: item.startAt,
  calendars: item.calendars.map(({ id, name, color }) => ({ id, name, color })),
});

/** The wire shape of a working item; meals never draw, so they never send. */
const overviewItemOf = (
  item: CompactCalendarItem,
): CalendarOverviewItem | null => {
  const base = {
    title: item.title,
    startDate: item.startDate,
    endDateExclusive: item.endDateExclusive,
  };
  switch (item.kind) {
    case "meal":
      return null;
    case "task":
      return { kind: item.kind, id: item.id, ...base, status: item.status };
    case "expense":
      return {
        kind: item.kind,
        id: item.id,
        ...base,
        future: item.future,
        cost: item.cost,
      };
    case "purchase":
      return {
        kind: item.kind,
        id: item.id,
        ...base,
        occurrence: item.occurrence,
        ledgerAmount: item.ledgerAmount,
      };
    case "project":
      return { kind: item.kind, id: item.id, ...base };
    case "planting":
      return {
        kind: item.kind,
        id: item.id,
        ...base,
        milestone: item.milestone,
      };
    case "shipment":
      return { kind: item.kind, id: item.id, ...base, stage: item.stage };
    case "outing":
      return {
        kind: item.kind,
        id: item.id,
        ...base,
        outingKind: item.outingKind,
      };
    case "event":
      return {
        kind: item.kind,
        id: item.id,
        ...base,
        allDay: item.allDay,
        recurring: item.recurring,
        startAt: item.startAt,
        calendars: item.calendars,
      };
  }
};

const sourceKindOf = (kind: CalendarItemKind): CalendarSourceKind =>
  kind === "expense" || kind === "purchase" ? "spending" : kind;

/**
 * The long periods' read: every day's figures and exact counts from the same
 * records, filters, member rules and roll-forward as `calendar.range`, and
 * only the records a long period of this window's length can draw. It skips
 * covers, source envelopes, recipe and nutrition totals, purchase lines and
 * spending categories; a day or record opened from it reads
 * {@link getCalendarDetail}.
 */
export async function getCalendarOverview(
  db: Database,
  input: CalendarRangeInput,
  options: { signal?: AbortSignal; member?: LedgerPartyShortcode | null } = {},
): Promise<CalendarOverviewOut> {
  const rollTo = rollForwardDay(input);
  const [window, late, plantingSeasons, events] = await Promise.all([
    getCompactCalendarItems(db, input, options),
    rollTo === null
      ? null
      : loadRolledForwardItems(db, input, getCompactCalendarItems, options),
    loadPlantingSeasons(db, input, options.signal),
    loadCalendarEventItems(db, input, options.signal),
  ]);
  options.signal?.throwIfAborted();
  const items = sortCalendarItems(
    [...(late?.items ?? []), ...window.items, ...events.map(compactEvent)],
    compactMealType,
  );
  const { days, rolled, placed } = bucketCalendarDays(
    input,
    items,
    (item) => ({ mealType: compactMealType(item) }),
    { itemIds: false },
  );
  const kindCounts: Partial<Record<CalendarSourceKind, number>> = {};
  for (const kind of calendarSourceKind.options)
    if (calendarSourceMatches(kind, input)) kindCounts[kind] = 0;
  for (const item of items) {
    if (!placed.has(calendarItemKey(item))) continue;
    const source = sourceKindOf(item.kind);
    kindCounts[source] = (kindCounts[source] ?? 0) + 1;
  }
  const scale = calendarOverviewScale(input);
  const floor = CALENDAR_OVERVIEW_SPEND_FLOOR[scale];
  const rolledKeys = new Set(rolled);
  // What the grid would leave out anyway never crosses the wire: recorded
  // spend under the period's floor, and shipments in a year.
  const drawable = (item: CompactCalendarItem) => {
    if (item.kind === "shipment") return calendarOverviewDrawsShipments(scale);
    if (rolledKeys.has(calendarItemKey(item))) return true;
    if (item.kind === "expense")
      return item.future || Math.abs(item.cost ?? 0) >= floor.expense;
    if (item.kind === "purchase")
      return Math.abs(item.ledgerAmount) >= floor.purchase;
    return true;
  };
  const overviewDays: Record<string, CalendarOverviewDay> = {};
  for (const [day, bucket] of Object.entries(days))
    overviewDays[day] = {
      actualSpend: bucket.actualSpend,
      plannedSpend: bucket.plannedSpend,
      taskCount: bucket.taskCount,
      openTaskCount: bucket.openTaskCount,
      mealCount: bucket.mealCount,
      dinnerCount: bucket.dinnerCount,
      unslottedMealCount: bucket.unslottedMealCount,
      itemCount: bucket.itemCount,
      busyCount: bucket.busyCount,
    };
  return {
    days: overviewDays,
    items: items.flatMap((item) => {
      const wire = drawable(item) ? overviewItemOf(item) : null;
      return wire ? [wire] : [];
    }),
    ...(plantingSeasons && { plantingSeasons }),
    ...(rollTo !== null &&
      late && {
        rollForward: {
          date: rollTo,
          itemIds: rolled,
          overflowCount: late.overflowCount,
        },
      }),
    kindCounts,
  };
}

/**
 * Late Tasks and planned Expenses dated from `startDate` up to (not
 * including) `endDateExclusive` and before `rollTo`, hydrated in full under
 * the input's filters and member rules. An overview's window holds these on
 * its own dates' read; a detail read of later days needs them because the
 * overview buckets them on the roll-forward day.
 */
const loadLateBetween = async (
  db: Database,
  input: CalendarRangeInput,
  rollTo: string,
  startDate: string,
  endDateExclusive: string,
  options: { signal?: AbortSignal; member?: LedgerPartyShortcode | null } = {},
): Promise<CalendarItem[]> => {
  const { signal, member } = options;
  const mineMember = effectiveOrderMember(input, member);
  const [taskCondition, expenseCondition] = await Promise.all([
    calendarSourceMatches("task", input)
      ? calendarSourceWhere(db, input, "task")
      : null,
    calendarSourceMatches("spending", input)
      ? calendarSourceWhere(db, input, "spending")
      : null,
  ]);
  const taskDue = sql<string>`${effectiveTaskDueDateSql()}`;
  const expenseDate = expense[calendarSources.spending.dates[0]];
  const q = getDb(db);
  const [tasks, expenses] = await Promise.all([
    taskCondition
      ? q
          .select({ code: task.shortcode })
          .from(task)
          .where(
            and(
              taskCondition,
              notDeleted(task),
              ne(task.status, "done"),
              or(isNotNull(task.dueDate), isNotNull(task.dueEndDate)),
              gte(taskDue, startDate),
              lt(taskDue, endDateExclusive),
              lt(taskDue, rollTo),
            ),
          )
      : [],
    expenseCondition
      ? q
          .select({ code: expense.shortcode })
          .from(expense)
          .where(
            and(
              expenseCondition,
              notDeleted(expense),
              eq(expense.future, true),
              ...(mineMember
                ? [isMineSql("expense", sql`${expense.id}`, mineMember)]
                : []),
              isNotNull(expenseDate),
              gte(expenseDate, startDate),
              lt(expenseDate, endDateExclusive),
              lt(expenseDate, rollTo),
            ),
          )
      : [],
  ]);
  signal?.throwIfAborted();
  const window = {
    startDate,
    endDateExclusive,
    members: input.members,
    membersExclude: input.membersExclude,
    orders: input.orders,
  };
  const [taskItems, expenseItems] = await Promise.all([
    tasks.length
      ? getCalendarItems(
          db,
          {
            ...window,
            kinds: ["task"],
            filters: {
              task: {
                ...input.filters?.task,
                ids: tasks.map((row) => parseShortcodeFor("task", row.code)),
              },
            },
          },
          { signal, member, lateOnly: true },
        )
      : { items: [] },
    expenses.length
      ? getCalendarItems(
          db,
          {
            ...window,
            kinds: ["spending"],
            filters: {
              spending: {
                ...input.filters?.spending,
                ids: expenses.map((row) =>
                  parseShortcodeFor("expense", row.code),
                ),
              },
            },
          },
          { signal, member, lateOnly: true },
        )
      : { items: [] },
  ]);
  return [...taskItems.items, ...expenseItems.items].filter(
    (item) =>
      (item.kind === "task" || (item.kind === "expense" && item.future)) &&
      calendarItemLateDays(item, rollTo) !== null,
  );
};

/**
 * Days inside an overview window in full, under the overview's own rules: its
 * filters and members, and its roll-forward day. Late records show on that day
 * only, so these days lose the ones they would otherwise hold; when that day is
 * among them, they gain every late record the overview bucketed there,
 * including those dated earlier in its window and the newest ones from before
 * it, capped from the overview's start as `calendar.range` caps them.
 * `rollForward.overflowCount` counts before the member filter, as the range's
 * does.
 */
export async function getCalendarDetail(
  db: Database,
  { parent, startDate, endDateExclusive }: CalendarDetailInput,
  options: {
    signal?: AbortSignal;
    today?: string;
    member?: LedgerPartyShortcode | null;
  } = {},
): Promise<CalendarRangeOut> {
  const rollTo = rollForwardDay(parent);
  const { rollForwardTo: _parentRollForward, ...scope } = parent;
  const days: CalendarRangeInput = { ...scope, startDate, endDateExclusive };
  const rollHere =
    rollTo !== null && rollTo >= startDate && rollTo < endDateExclusive
      ? rollTo
      : null;
  const [window, beforeParent, between, plantingSeasons, events] =
    await Promise.all([
      getCalendarItems(db, days, options),
      rollHere === null
        ? null
        : loadRolledForwardItems(db, parent, getCalendarItems, options),
      rollHere !== null && parent.startDate < startDate
        ? loadLateBetween(
            db,
            parent,
            rollHere,
            parent.startDate,
            startDate,
            options,
          )
        : [],
      loadPlantingSeasons(db, days, options.signal),
      loadCalendarEventItems(db, days, options.signal),
    ]);
  options.signal?.throwIfAborted();
  const late = (item: CalendarItem) =>
    rollTo !== null && calendarItemLateDays(item, rollTo) !== null;
  const seen = new Set<string>();
  const items = sortCalendarItems(
    [
      ...(beforeParent?.items ?? []),
      ...between,
      ...(rollHere === null
        ? window.items.filter((item) => !late(item))
        : window.items),
      ...events,
    ].filter((item) => {
      const key = calendarItemKey(item);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
    richMealType,
  );
  const { days: summaries, rolled } = summarizeCalendarDays(
    rollHere === null ? days : { ...days, rollForwardTo: rollHere },
    items,
  );
  return {
    items: withCalendarCards(items, options.today),
    days: summaries,
    ...(plantingSeasons && { plantingSeasons }),
    ...(rollHere !== null &&
      beforeParent && {
        rollForward: {
          date: rollHere,
          itemIds: rolled,
          overflowCount: beforeParent.overflowCount,
        },
      }),
  };
}

const timelineTaskRead = rawTaskOut.pick({
  id: true,
  name: true,
  due: true,
  status: true,
  projectName: true,
  assigneeId: true,
});

/**
 * The Schedule timeline's lean read: the Schedule's Tasks and Plantings with
 * only the fields the timeline lays out, Plantings whose season straddles the
 * window included. Same filters, member rules and order as
 * {@link getCalendarSchedule}; no field envelopes, media or relations.
 */
export async function getCalendarTimeline(
  db: Database,
  input: CalendarRangeInput,
  options: { signal?: AbortSignal } = {},
): Promise<CalendarTimelineOut> {
  const endInclusive = shiftPlainDate(input.endDateExclusive, -1);
  const wantsTask = calendarSourceMatches("task", input);
  const wantsPlanting = calendarSourceMatches("planting", input);
  const memberFilter = hasMemberFilter(input);
  const [taskCondition, plantingCondition] = await Promise.all([
    wantsTask ? calendarSourceWhere(db, input, "task") : null,
    wantsPlanting ? calendarSourceWhere(db, input, "planting") : null,
  ]);
  const [taskCodes, plantingRows, household] = await Promise.all([
    taskCondition
      ? getDb(db)
          .select({ code: task.shortcode })
          .from(task)
          .where(
            and(
              notDeleted(task),
              or(
                and(isNull(task.dueDate), isNull(task.dueEndDate)),
                and(
                  lte(
                    sql`coalesce(${task.dueDate}, ${task.dueEndDate})`,
                    endInclusive,
                  ),
                  gte(effectiveTaskDueDateSql(), input.startDate),
                ),
              ),
              taskCondition,
            ),
          )
      : [],
    plantingCondition
      ? loadTimelinePlantings(db, input, endInclusive, plantingCondition)
      : [],
    memberFilter ? loadHouseholdMemberShortcodes(db) : Promise.resolve([]),
  ]);
  options.signal?.throwIfAborted();
  const taskRows = taskCodes.length
    ? (
        await taskScaffold.get(
          db,
          taskCodes.map((row) => row.code),
          Object.keys(timelineTaskRead.shape),
        )
      ).data.map((row) => timelineTaskRead.parse(row))
    : [];
  const tasks = (
    memberFilter
      ? taskRows.filter((row) =>
          matchesCalendarMembers(
            row.assigneeId ? [row.assigneeId] : [],
            household,
            input.members,
            input.membersExclude,
          ),
        )
      : taskRows
  ).map((row) => ({
    id: row.id,
    name: row.name,
    due: row.due,
    status: row.status,
    projectName: row.projectName,
  }));
  // A planting belongs to the household, never to one member.
  const plantings =
    memberFilter &&
    !matchesCalendarMembers([], household, input.members, input.membersExclude)
      ? []
      : plantingRows;
  tasks.sort(
    (a, b) =>
      (a.due?.start ?? a.due?.end ?? "9999-12-31").localeCompare(
        b.due?.start ?? b.due?.end ?? "9999-12-31",
      ) || a.name.localeCompare(b.name),
  );
  plantings.sort(
    (a, b) =>
      (
        a.season?.start ??
        a.plannedTransplantOn ??
        a.transplantedOn ??
        a.season?.end ??
        "9999-12-31"
      ).localeCompare(
        b.season?.start ??
          b.plannedTransplantOn ??
          b.transplantedOn ??
          b.season?.end ??
          "9999-12-31",
      ) || a.displayName.localeCompare(b.displayName),
  );
  return { tasks, plantings };
}
