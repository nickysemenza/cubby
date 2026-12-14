import {
  calendarBeneficiarySource,
  calendarMealSource,
  calendarTaskSource,
  calendarExpenseSource,
  calendarProjectSource,
  calendarPurchaseSource,
  calendarPlantingSource,
  calendarShipmentSource,
  rawCalendarMealSource,
  rawCalendarTaskSource,
  rawCalendarExpenseSource,
  rawCalendarProjectSource,
} from "@cubby/schemas/calendar";
import type {
  CalendarDaySummary,
  CalendarItem,
  CalendarSourceKind,
  CalendarRangeInput,
  CalendarRangeOut,
  EntityCalendarSourceKind,
} from "@cubby/schemas/calendar";
import {
  calendarSources,
  calendarItemKey,
  calendarItemLateDays,
  calendarSourceMatches,
  matchesCalendarMembers,
} from "@cubby/schemas/calendar";
import { CALENDAR_KIND_SPECS } from "@cubby/schemas/calendar-kind-spec";
import type { RawCalendarItem } from "@cubby/schemas/calendar-raw-read";
import { entityRefKey } from "@cubby/schemas/entity";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  type ExpenseId,
  parseEntityId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import {
  MEAL_TYPE_LABELS,
  type MealType,
  mealTypeRank,
} from "@cubby/schemas/meal-classification";
import { rawMealOutput } from "@cubby/schemas/meal-raw-read";
import type { MeasureEstimate } from "@cubby/schemas/nutrition";
import {
  type RawCalendarScheduleOut,
  rawExpenseOut,
  rawTaskOut,
} from "@cubby/schemas/work-raw-read";
import { cents, dollars } from "@cubby/shared";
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
  planting,
  product,
  productCategory,
  project,
  shipment,
  spendingCategory,
  task,
} from "~/server/db/schema";
import {
  type ExpenseSpendingAllocationRow,
  loadExpenseSpendingAllocations,
} from "~/server/domains/expense/repo/expense-spending-allocation";
import { expenseScaffold } from "~/server/domains/expense/repo/lookup";
import {
  plantingScaffold,
  readPlantingsByIds,
} from "~/server/domains/garden/repo/garden";
import { mealScaffold } from "~/server/domains/meal/repo/crud";
import { projectScaffold } from "~/server/domains/project/repo/lookup";
// Purchase field reads below resolve through the read ports this scaffold
// registers; without the import, they depend on module load order.
import "~/server/domains/purchase/repo/purchase";
import { loadProjectDateWindows } from "~/server/domains/project/repo/subtree";
import { loadPurchaseSpending } from "~/server/domains/purchase/repo/purchase-spending";
import { shipmentScaffold } from "~/server/domains/shipment/repo/entity-repository";
import { readTasksByIds } from "~/server/domains/task/repo/crud";
import { effectiveTaskDueDateSql } from "~/server/domains/task/repo/helpers";
import { taskScaffold } from "~/server/domains/task/repo/lookup";
import { resolvePublicEntityDisplayCovers } from "~/server/entity-kernel/repo/entity-display-image";
import { publicFieldEnvelopeBatch } from "~/server/generic/derived/repo/public-read";
import type { PageFieldReadContexts } from "~/server/generic/derived/repo/read-context";
import type { NestedListScaffold } from "~/server/generic/list/repo/list";

import { loadCalendarEventItems } from "./calendar-events";
import {
  loadCalendarPlantings,
  loadCalendarPlantingSeasons,
  loadSchedulePlantingIds,
  mapPlantingItems,
  mapPlantingSeasons,
} from "./calendar-plantings";
import { loadCalendarShipmentItems } from "./calendar-shipments";

const NO_MEALS: MeasureEstimate = { status: "unavailable", reason: "empty" };

const emptyDaySummary = (): CalendarDaySummary => ({
  actualSpend: 0,
  plannedSpend: 0,
  mealKcal: NO_MEALS,
  taskCount: 0,
  openTaskCount: 0,
  mealCount: 0,
  dinnerCount: 0,
  unslottedMealCount: 0,
  itemIds: [],
});

/** How an unnamed meal names itself: its slot, or the generic fallback. */
const mealTypeTitle = (mealType: MealType | null): string =>
  mealType ? MEAL_TYPE_LABELS[mealType] : "Meal";

/** Slot ordering — `mealTypeValues` is clock order — applied only when both
 *  items are meals. */
const mealSlotDelta = (a: CalendarItem, b: CalendarItem): number =>
  a.kind === "meal" && b.kind === "meal"
    ? mealTypeRank(fieldValueOf(a.source.fields.mealType)) -
      mealTypeRank(fieldValueOf(b.source.fields.mealType))
    : 0;

const sourceTables = {
  meal,
  task,
  spending: expense,
  project,
  planting,
  shipment,
};
const sourceScaffolds = {
  meal: mealScaffold,
  task: taskScaffold,
  spending: expenseScaffold,
  project: projectScaffold,
  planting: plantingScaffold,
  shipment: shipmentScaffold,
} satisfies Record<
  EntityCalendarSourceKind,
  NestedListScaffold<
    "meal" | "task" | "expense" | "project" | "planting" | "shipment"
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
  projectName: true,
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
  projectName: true,
  productName: true,
});

const loadCalendarMeals = async (
  db: Database,
  input: CalendarRangeInput,
  endInclusive: string,
  page?: { limit: number; offset: number },
) => {
  if (!calendarSourceMatches("meal", input))
    return { rows: [], hasMore: false, fieldReads: undefined };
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
  const codes = await (page
    ? query.limit(page.limit).offset(page.offset)
    : query);
  const read = await mealScaffold.get(
    db,
    codes.map((row) => row.code),
    Object.keys(calendarMealRead.shape),
    undefined,
    { includeFieldReads: true },
  );
  return {
    rows: read.data.map((row) => calendarMealRead.parse(row)),
    hasMore: page !== undefined && codes.length === page.limit,
    fieldReads: read.fieldReads,
  };
};

const loadCalendarTasks = async (
  db: Database,
  input: CalendarRangeInput,
  endInclusive: string,
  page?: { limit: number; offset: number },
) => {
  if (!calendarSourceMatches("task", input))
    return { rows: [], hasMore: false, fieldReads: undefined };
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
  const codes = await (page
    ? query.limit(page.limit).offset(page.offset)
    : query);
  const read = await taskScaffold.get(
    db,
    codes.map((row) => row.code),
    Object.keys(calendarTaskRead.shape),
    undefined,
    { includeFieldReads: true },
  );
  return {
    rows: read.data.map((row) => calendarTaskRead.parse(row)),
    hasMore: page !== undefined && codes.length === page.limit,
    fieldReads: read.fieldReads,
  };
};

const loadCalendarExpenses = async (
  db: Database,
  input: CalendarRangeInput,
  endInclusive: string,
) => {
  if (!calendarSourceMatches("spending", input))
    return { rows: [], fieldReads: undefined };
  const condition = await calendarSourceWhere(db, input, "spending");
  const codes = await getDb(db)
    .select({ code: expense.shortcode })
    .from(expense)
    .where(
      and(
        condition,
        or(isNull(expense.purchaseId), eq(expense.future, true)),
        sql`NOT (coalesce(${expense.cost}, 0) = 0 AND coalesce(${expense.productQuantity}, 0) < 0)`,
        isNotNull(expense[calendarSources.spending.dates[0]]),
        gte(expense[calendarSources.spending.dates[0]], input.startDate),
        lte(expense[calendarSources.spending.dates[0]], endInclusive),
      ),
    )
    .orderBy(asc(expense.date), asc(expense.name));
  const read = await expenseScaffold.get(
    db,
    codes.map((row) => row.code),
    Object.keys(calendarExpenseRead.shape),
    undefined,
    { includeFieldReads: true },
  );
  return {
    rows: read.data.map((row) => calendarExpenseRead.parse(row)),
    fieldReads: read.fieldReads,
  };
};

const loadCalendarPurchaseItems = async (
  db: Database,
  input: CalendarRangeInput,
): Promise<RawCalendarItem[]> => {
  if (!calendarSourceMatches("spending", input)) return [];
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
  return events
    .filter(
      (event) =>
        !(
          event.lines.length > 0 &&
          event.lines.every(
            ({ line }) =>
              (line.cost ?? 0) === 0 && (line.productQuantity ?? 0) < 0,
          )
        ),
    )
    .map((event) => ({
      kind: "purchase",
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
    }));
};

const loadCalendarProjects = async (
  db: Database,
  input: CalendarRangeInput,
) => {
  if (!calendarSourceMatches("project", input)) return [];
  const condition = await calendarSourceWhere(db, input, "project");
  return getDb(db)
    .select({
      id: project.id,
      shortcode: project.shortcode,
      name: project.name,
      status: project.status,
      kind: project.kind,
    })
    .from(project)
    .where(condition);
};

const mapMealItems = async (
  meals: Awaited<ReturnType<typeof loadCalendarMeals>>["rows"],
): Promise<RawCalendarItem[]> => {
  return meals.map((meal) => ({
    kind: "meal",
    id: meal.id,
    title: meal.name || mealTypeTitle(meal.mealType),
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
  values: Awaited<ReturnType<typeof loadCalendarTasks>>["rows"],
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
            projectName: value.projectName,
            assignedProjectName:
              value.fieldResolutions?.projectId?.mode === "explicit"
                ? value.projectName
                : null,
            subjectProductName: value.subjectProductName,
            displayImages: [],
          },
        ]
      : [];
  });

const mapExpenseItems = (
  values: Awaited<ReturnType<typeof loadCalendarExpenses>>["rows"],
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
            projectName: value.projectName,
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

/** Google events within a day: all-day first, then by start time. */
const eventTimeDelta = (a: CalendarItem, b: CalendarItem): number => {
  if (a.kind !== "event" || b.kind !== "event") return 0;
  if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;
  return (a.startAt ?? "").localeCompare(b.startAt ?? "");
};

const sortCalendarItems = (items: CalendarItem[]) =>
  items.sort(
    (a, b) =>
      a.startDate.localeCompare(b.startDate) ||
      CALENDAR_KIND_SPECS[a.kind].sectionOrder -
        CALENDAR_KIND_SPECS[b.kind].sectionOrder ||
      mealSlotDelta(a, b) ||
      eventTimeDelta(a, b) ||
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

const summarizeCalendarDays = (
  input: CalendarRangeInput,
  items: CalendarItem[],
) => {
  const days: Record<string, CalendarDaySummary> = {};
  const mealKcalByDay: Record<string, MeasureEstimate[]> = {};
  for (
    let day = input.startDate;
    day < input.endDateExclusive;
    day = shiftPlainDate(day, 1)
  ) {
    days[day] = emptyDaySummary();
    mealKcalByDay[day] = [];
  }
  const rollTo = rollForwardDay(input);
  const rolled: string[] = [];
  for (const item of items) {
    // A late item is the day's business on `rollTo` and nowhere else.
    const late = rollTo !== null && calendarItemLateDays(item, rollTo) !== null;
    if (late) rolled.push(calendarItemKey(item));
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
    for (
      let day = firstDay;
      day < lastExclusive;
      day = shiftPlainDate(day, 1)
    ) {
      const summary = days[day];
      if (!summary) continue;
      summary.itemIds.push(calendarItemKey(item));
      if (item.kind === "meal") {
        mealKcalByDay[day]?.push(item.mealTotals.kcal);
        const mealType = fieldValueOf(item.source.fields.mealType);
        summary.mealCount += 1;
        if (mealType === "dinner") summary.dinnerCount += 1;
        else if (mealType === null) summary.unslottedMealCount += 1;
      } else if (item.kind === "task") {
        summary.taskCount += 1;
        if (item.status !== "done") summary.openTaskCount += 1;
      } else if (item.kind === "expense") {
        if (item.future) summary.plannedSpend += item.cost ?? 0;
        else summary.actualSpend += item.cost ?? 0;
      } else if (item.kind === "purchase")
        summary.actualSpend += item.ledgerAmount;
    }
  }
  for (const [day, kcal] of Object.entries(mealKcalByDay)) {
    const summary = days[day];
    if (summary && kcal.length) summary.mealKcal = aggregateEstimates(kcal);
  }
  return { days, rolled };
};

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
    publicFieldEnvelopeBatch({
      db,
      contexts,
      reads: spendingRows.map((row) => ({
        entity: "expense" as const,
        schema: calendarBeneficiarySource,
        row: {
          id: row.shortcode,
          name: row.name,
          effectiveBeneficiaries: null,
        },
      })),
    }),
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
    beneficiarySources: new Map(
      spendingRows.flatMap((row, index) => {
        const source = beneficiaries[index];
        return source ? [[row.shortcode, source] as const] : [];
      }),
    ),
  };
};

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

/**
 * One bounded read for the unified planning calendar. Date-only comparisons
 * stay as YYYY-MM-DD strings; ReUI Date conversion is a client boundary.
 */
async function getCalendarItems(
  db: Database,
  input: CalendarRangeInput,
  page?: { limit: number; offset: number },
): Promise<{ items: CalendarItem[]; hasMore: boolean }> {
  const endInclusive = shiftPlainDate(input.endDateExclusive, -1);
  // Omitted `kinds` means every kind, less any `kindsExclude`. A
  // narrowed request skips whole reads rather than filtering after the fact —
  // the ICS feed asks for meals + tasks (or, for the garden feed, plantings),
  // and the project branch it drops is a whole-tree date fold it would
  // otherwise pay for on every poll.
  const wants = (kind: CalendarSourceKind) =>
    calendarSourceMatches(kind, input);

  const [
    mealPage,
    taskPage,
    expensePage,
    purchaseItems,
    projectRows,
    plantingRows,
    shipmentItems,
    projectDates,
  ] = await Promise.all([
    loadCalendarMeals(db, input, endInclusive, page),
    loadCalendarTasks(db, input, endInclusive, page),
    loadCalendarExpenses(db, input, endInclusive),
    loadCalendarPurchaseItems(db, input),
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
        ).then((condition) =>
          loadCalendarShipmentItems(db, input, endInclusive, condition),
        )
      : Promise.resolve([]),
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

  const [mealItems, projectItems] = await Promise.all([
    mapMealItems(mealPage.rows),
    mapProjectItems(projectRows, projectDates, input),
  ]);
  const taskItems = mapTaskItems(taskPage.rows);
  const expenseItems = mapExpenseItems(expensePage.rows);
  const items = [
    ...mealItems,
    ...taskItems,
    ...expenseItems,
    ...purchaseItems,
    ...projectItems,
    ...mapPlantingItems(plantingRows, input),
    ...shipmentItems,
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
  const hasMemberFilter = Boolean(
    input.members?.length || input.membersExclude?.length,
  );
  // The cover query is the range's slowest statement; spending reads run beside it.
  const [
    { spendingByLine, allocations, spendingCategoryEmoji, beneficiarySources },
    covers,
    householdMemberIds,
    mealMembersById,
    projectMembersById,
  ] = await Promise.all([
    loadSpendingContext(db, spendingLineCodes, contexts),
    resolvePublicEntityDisplayCovers(db, [
      ...items.map((item) => ({ entityKind: item.kind, entityId: item.id })),
      ...productCoverRefs,
      ...carrierCoverRefs,
    ]),
    hasMemberFilter ? loadHouseholdMemberShortcodes(db) : Promise.resolve([]),
    hasMemberFilter
      ? loadMealMemberShortcodes(
          db,
          mealItems.map((item) => item.id),
        )
      : Promise.resolve(new Map<string, string[]>()),
    hasMemberFilter
      ? loadProjectAssigneeShortcodes(
          db,
          projectItems.map((item) => item.id),
        )
      : Promise.resolve(new Map<string, string[]>()),
  ]);
  type SpendingParty = NonNullable<
    Extract<CalendarItem, { kind: "expense" }>["spendingContext"]
  >["parties"][number];
  const sourceSchemas = {
    meal: calendarMealSource,
    task: calendarTaskSource,
    expense: calendarExpenseSource,
    purchase: calendarPurchaseSource,
    project: calendarProjectSource,
    planting: calendarPlantingSource,
    shipment: calendarShipmentSource,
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
    const parties = new Map<string, SpendingParty>();
    for (const row of rows) {
      const source = beneficiarySources.get(row.shortcode);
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
          parties: [...parties.values()].sort((a, b) =>
            a.name.localeCompare(b.name),
          ),
        },
      }),
    } as CalendarItem;
  });
  let filtered = hydrated;
  if (hasMemberFilter) {
    const householdSet = new Set(householdMemberIds);
    const taskAssigneeById = new Map(
      taskPage.rows.flatMap((row) =>
        row.assigneeId ? [[row.id, row.assigneeId] as const] : [],
      ),
    );
    const memberIdsFor = (item: CalendarItem): string[] => {
      switch (item.kind) {
        case "meal":
          return mealMembersById.get(item.id) ?? [];
        case "task": {
          const assignee = taskAssigneeById.get(item.id);
          return assignee ? [assignee] : [];
        }
        case "project":
          return projectMembersById.get(item.id) ?? [];
        case "planting":
          return [];
        case "shipment":
          return item.purchaser ? [item.purchaser.id] : [];
        case "expense":
          return (item.spendingContext?.parties ?? []).map((party) => party.id);
        case "purchase": {
          const parties = item.spendingContext?.parties ?? [];
          const individual = parties
            .filter((party) => householdSet.has(party.id))
            .map((party) => party.id);
          if (individual.length > 0) return individual;
          if (parties.length > 0) return [];
          return item.purchaser ? [item.purchaser.id] : [];
        }
        // Google events never come from this entity read (see
        // `loadCalendarEventItems`); the case keeps the switch exhaustive.
        case "event":
          return item.memberIds;
      }
    };
    filtered = hydrated.filter((item) =>
      matchesCalendarMembers(
        memberIdsFor(item),
        householdMemberIds,
        input.members,
        input.membersExclude,
      ),
    );
  }
  return {
    items: sortCalendarItems(filtered),
    hasMore:
      mealPage.hasMore ||
      taskPage.hasMore ||
      (page !== undefined && plantingRows.length === page.limit),
  };
}

type CategoryShare = {
  id: string;
  name: string;
  emoji: string | null;
  amount: number | null;
};

/** Sum shares per category, largest first; one unpriced share makes the category's amount unknown. */
function categoryShares(shares: readonly CategoryShare[]) {
  const byId = new Map<string, CategoryShare & { count: number }>();
  for (const share of shares) {
    const existing = byId.get(share.id);
    byId.set(share.id, {
      ...share,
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
      (kind) => kind !== "meal" && kind !== "task" && kind !== "planting",
    )
  )
    throw new Error(
      "Calendar feed pages require meal, task, or planting kinds",
    );
  const limit = 100;
  await withTransactionDatabase(
    db,
    async (snapshotDb) => {
      for (let offset = 0; ; offset += limit) {
        const page = await getCalendarItems(snapshotDb, input, {
          limit,
          offset,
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
) => {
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
const loadRolledForwardItems = async (
  db: Database,
  input: CalendarRangeInput,
): Promise<{ items: CalendarItem[]; overflowCount: number }> => {
  const late = await loadLateBeforeWindow(db, input);
  const oldest = (rows: readonly { date: string }[]) =>
    rows.reduce(
      (first, row) => (row.date < first ? row.date : first),
      shiftPlainDate(input.startDate, -1),
    );
  const before = {
    endDateExclusive: input.startDate,
    members: input.members,
    membersExclude: input.membersExclude,
  };
  const [tasks, expenses] = await Promise.all([
    late.tasks.length
      ? getCalendarItems(db, {
          ...before,
          startDate: oldest(late.tasks),
          kinds: ["task"],
          filters: {
            task: {
              ...input.filters?.task,
              ids: late.tasks.map((row) => parseShortcodeFor("task", row.code)),
            },
          },
        })
      : { items: [] },
    late.expenses.length
      ? getCalendarItems(db, {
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
        })
      : { items: [] },
  ]);
  return {
    items: [
      ...tasks.items.filter((item) => item.kind === "task"),
      // The spending read also returns the Purchases those lines belong to.
      ...expenses.items.filter(
        (item) => item.kind === "expense" && item.future,
      ),
    ],
    overflowCount: late.overflowCount,
  };
};

/** Every planting in the ground during the window, for the season bars. */
const loadPlantingSeasons = async (db: Database, input: CalendarRangeInput) => {
  if (!calendarSourceMatches("planting", input)) return undefined;
  const hasMemberFilter = Boolean(
    input.members?.length || input.membersExclude?.length,
  );
  // A planting belongs to the household, never to one member.
  if (
    hasMemberFilter &&
    !matchesCalendarMembers(
      [],
      await loadHouseholdMemberShortcodes(db),
      input.members,
      input.membersExclude,
    )
  )
    return [];
  return mapPlantingSeasons(
    await loadCalendarPlantingSeasons(
      db,
      input,
      shiftPlainDate(input.endDateExclusive, -1),
      await calendarSourceWhere(db, input, "planting"),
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
): Promise<CalendarRangeOut> {
  const rollTo = rollForwardDay(input);
  const [window, late, plantingSeasons, events] = await Promise.all([
    getCalendarItems(db, input),
    rollTo === null ? null : loadRolledForwardItems(db, input),
    loadPlantingSeasons(db, input),
    loadCalendarEventItems(db, input),
  ]);
  const items =
    late?.items.length || events.length
      ? sortCalendarItems([...(late?.items ?? []), ...window.items, ...events])
      : window.items;
  const { days, rolled } = summarizeCalendarDays(input, items);
  return {
    items,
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
  const hasMemberFilter = Boolean(
    input.members?.length || input.membersExclude?.length,
  );
  const [rawTasks, rawPlantings, householdMemberIds] = await Promise.all([
    readTasksByIds(
      db,
      taskIds.map((row) => row.id),
    ),
    readPlantingsByIds(
      db,
      plantingIds.map((row) => parseEntityId("planting", row.id)),
    ),
    hasMemberFilter ? loadHouseholdMemberShortcodes(db) : Promise.resolve([]),
  ]);
  const tasks = hasMemberFilter
    ? rawTasks.filter((row) =>
        matchesCalendarMembers(
          row.assigneeId ? [row.assigneeId] : [],
          householdMemberIds,
          input.members,
          input.membersExclude,
        ),
      )
    : rawTasks;
  const plantings = hasMemberFilter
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
        a.transplantedOn ??
        a.season?.end ??
        "9999-12-31"
      ).localeCompare(
        b.season?.start ?? b.transplantedOn ?? b.season?.end ?? "9999-12-31",
      ) || a.displayName.localeCompare(b.displayName),
  );
  return { tasks, plantings };
}
