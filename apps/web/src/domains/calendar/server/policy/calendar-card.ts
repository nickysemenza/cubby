/**
 * The words on a calendar card, for every kind. `calendar.range` and
 * `calendar.detail` attach them after assembling their items; web and Apple
 * display them as they are. Pure: everything comes from the item and the
 * household's today.
 */
import {
  CALENDAR_PLANTING_MILESTONE_LABELS,
  type CalendarCardText,
  type CalendarCardTone,
  type CalendarItem,
  type CalendarItemKind,
} from "@cubby/schemas/calendar";
import { dataQuality } from "@cubby/schemas/data-quality-shape";
import { isPurchaseAdjustmentExpense } from "@cubby/schemas/expense-line-kind";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  MEAL_KIND_LABELS,
  MEAL_TYPE_LABELS,
} from "@cubby/schemas/meal-classification";
import { hasKnownEstimate } from "@cubby/schemas/nutrition";
import { OUTING_KIND_LABELS } from "@cubby/schemas/outing-fields";
import { TRADE_LABELS, type Trade } from "@cubby/schemas/project";
import { PROJECT_STATUS_LABELS } from "@cubby/schemas/project-fields";
import { selectControlOptions } from "@cubby/schemas/select-control-options";
import { SUGGESTED_CATEGORY_LABEL } from "@cubby/schemas/spending-classification";
import { TASK_STATUS_LABELS } from "@cubby/schemas/task-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";

import { itemSpanLabel } from "~/domains/calendar/calendar-span";
import { compactTrackingNumber } from "~/domains/shipment/labels";
import { formatInstant } from "~/lib/date-format";
import { householdLocalDate, plainDateDaysBetween } from "~/lib/household-date";
import { formatCurrency } from "~/lib/number-format";
import { compactCostText, compactEstimateText } from "~/lib/nutrition-format";

type ItemOf<K extends CalendarItemKind> = Extract<CalendarItem, { kind: K }>;
type CardMoney = CalendarCardText["money"];
type SpendingItem = ItemOf<"expense"> | ItemOf<"purchase">;

const EMPTY_CARD: CalendarCardText = {
  statusLabel: null,
  money: null,
  context: null,
  contextFull: null,
  detail: null,
  gap: null,
  tentative: null,
};

const join = (parts: readonly (string | null | undefined | false)[]) =>
  parts.filter(Boolean).join(" · ") || null;

const sameText = (left: string, right: string) =>
  left.trim().toLowerCase() === right.trim().toLowerCase();

const tradeLabel = (trade: Trade | null) =>
  trade === null ? null : TRADE_LABELS[trade];

/** The largest spending-category share, naming how many others the event splits into. */
function spendingCategoryText(item: SpendingItem): string | null {
  const [first, ...rest] = item.spendingContext?.spendingCategories ?? [];
  if (!first) return null;
  return [
    first.emoji,
    first.name,
    first.suggested ? `(${SUGGESTED_CATEGORY_LABEL})` : null,
    rest.length ? `+${rest.length}` : null,
  ]
    .filter(Boolean)
    .join(" ");
}

/** Category first, then the Projects the spending names. */
const spendingContextText = (item: SpendingItem) =>
  join([
    spendingCategoryText(item),
    ...(item.spendingContext?.projectNames ?? []),
  ]);

/** The vendor as context, unless the title already names it. */
const vendorContext = (item: SpendingItem, vendor: string | null) =>
  vendor && !sameText(vendor, item.title) ? vendor : null;

/** Money reads to the cent; a refund keeps a real minus as well as its colour. */
function spendingMoney(
  amount: number | null,
  tone: CalendarCardTone,
): CardMoney {
  if (amount == null) return null;
  return amount < 0
    ? {
        text: `−${formatCurrency(Math.abs(amount))}`,
        tone: "positive",
        icon: null,
      }
    : { text: formatCurrency(amount), tone, icon: null };
}

/** How far off a dated commitment is, for the ones a member still acts on. */
function dueText(date: string, today: string): string | null {
  const days = plainDateDaysBetween(today, date);
  if (days < 0) return `Overdue ${countLabel(-days, "day")}`;
  if (days === 0) return "Due today";
  if (days === 1) return "Due tomorrow";
  return days <= 14 ? `Due in ${days} days` : null;
}

function mealCard(item: ItemOf<"meal">): Partial<CalendarCardText> {
  const { fields } = item.source;
  const mealType = fieldValueOf(fields.mealType);
  const mealKind = fieldValueOf(fields.mealKind);
  const { cost, kcal } = item.mealTotals;
  const gaps =
    dataQuality.safeParse(fieldValueOf(fields.dataQuality)).data?.gaps ?? [];
  return {
    money: hasKnownEstimate(cost)
      ? { text: compactCostText(cost), tone: "muted", icon: null }
      : null,
    context: join([
      mealType ? MEAL_TYPE_LABELS[mealType] : null,
      mealKind && mealKind !== "cooked" ? MEAL_KIND_LABELS[mealKind] : null,
      hasKnownEstimate(kcal)
        ? `${compactEstimateText(kcal, "kcal")} kcal`
        : null,
    ]),
    detail:
      (fieldValueOf(fields.recipeNames) ?? [])
        .filter((name) => !sameText(name, item.title))
        .join(", ") || null,
    gap: gaps.length ? countLabel(gaps.length, "gap") : null,
  };
}

function taskCard(
  item: ItemOf<"task">,
  today: string,
): Partial<CalendarCardText> {
  return {
    statusLabel: TASK_STATUS_LABELS[item.status],
    context: join([
      item.assignedProjectName,
      tradeLabel(fieldValueOf(item.source.fields.trade)),
    ]),
    detail: join([
      itemSpanLabel(item, today) ??
        (item.status === "done" ? null : dueText(item.startDate, today)),
      item.subjectProductName,
    ]),
  };
}

function expenseCard(
  item: ItemOf<"expense">,
  today: string,
): Partial<CalendarCardText> {
  const tone = !item.future
    ? "default"
    : item.startDate < today
      ? "destructive"
      : "warning";
  return {
    money: spendingMoney(item.cost, tone),
    context: join([item.future && "Planned", spendingContextText(item)]),
    detail: item.future
      ? dueText(item.startDate, today)
      : join([
          vendorContext(item, fieldValueOf(item.source.fields.vendor)),
          item.productName,
          tradeLabel(fieldValueOf(item.source.fields.trade)),
        ]),
  };
}

/** The purchased items by name, else what stands in for them. */
function purchaseDetail(item: ItemOf<"purchase">): string | null {
  const cardOnly = item.basis === "settlement" ? "Card only" : null;
  const adjustments = item.lines.filter(isPurchaseAdjustmentExpense);
  const names = item.lines
    .filter((line) => !isPurchaseAdjustmentExpense(line))
    .map((line) => line.productName ?? line.name);
  const [first] = names;
  if (first === undefined) {
    if (cardOnly) return cardOnly;
    return adjustments.length > 0
      ? join([countLabel(adjustments.length, "line"), adjustments[0]?.name])
      : vendorContext(item, item.vendor);
  }
  if (names.length === 1) return sameText(item.title, first) ? cardOnly : first;
  const more = names.length > 2 ? ` +${names.length - 2}` : "";
  return join([
    `${names.length} items`,
    `${names.slice(0, 2).join(", ")}${more}`,
  ]);
}

function shipmentCard(
  item: ItemOf<"shipment">,
  today: string,
): Partial<CalendarCardText> {
  const context = compactTrackingNumber(item.trackingNumber, 4);
  const text = {
    context,
    contextFull: context === item.trackingNumber ? null : item.trackingNumber,
  };
  if (item.stage !== "eta")
    return {
      ...text,
      money: {
        text: item.statusLabel ?? "Delivered",
        tone: "positive",
        icon: "delivered",
      },
    };
  // An estimate with no latest day ("after Tuesday") is never late.
  const late =
    !item.reportOnly &&
    item.etaBounds?.until !== null &&
    item.endDateExclusive <= today;
  const arrivesToday = item.startDate <= today && today < item.endDateExclusive;
  const money = (): NonNullable<CardMoney> => {
    if (item.status === "delayed" || item.status === "exception")
      return {
        text: item.statusLabel ?? "Late",
        tone: "warning",
        icon: "warning",
      };
    if (item.status === "out_for_delivery")
      return { text: "Out for delivery", tone: "accent", icon: null };
    if (late) return { text: "Late", tone: "warning", icon: "warning" };
    if (arrivesToday || item.reportOnly || item.status === "in_transit")
      return {
        text:
          item.statusLabel && item.status !== "delivered"
            ? item.statusLabel
            : "Arriving today",
        tone: "muted",
        icon: null,
      };
    return { text: "Expected", tone: "muted", icon: null };
  };
  return {
    ...text,
    money: money(),
    detail: item.etaWindow,
    tentative:
      item.reportOnly && !arrivesToday
        ? null
        : late
          ? "late"
          : arrivesToday
            ? "today"
            : "future",
  };
}

function eventCard(item: ItemOf<"event">): Partial<CalendarCardText> {
  const time = item.allDay
    ? "All day"
    : [item.startAt, item.endAt]
        .flatMap((at) => (at ? [formatInstant(at, "clock")] : []))
        .join(" – ");
  return {
    statusLabel: item.recurring ? "Recurring" : null,
    context: join([time, item.location]),
    detail: join([
      ...item.calendars.map(({ name }) => name),
      item.recurring && "Recurring",
    ]),
  };
}

function cardLines(
  item: CalendarItem,
  today: string,
): Partial<CalendarCardText> {
  switch (item.kind) {
    case "meal":
      return mealCard(item);
    case "task":
      return taskCard(item, today);
    case "expense":
      return expenseCard(item, today);
    case "purchase":
      return {
        money: spendingMoney(item.cost, "default"),
        context: join([
          item.occurrence === "refund" && "Refund",
          spendingContextText(item),
        ]),
        detail: purchaseDetail(item),
      };
    case "project": {
      const kind = fieldValueOf(item.source.fields.kind);
      const statusLabel = PROJECT_STATUS_LABELS[item.status];
      return {
        statusLabel,
        context: join([
          statusLabel,
          selectControlOptions.projectKind.find(({ value }) => value === kind)
            ?.label,
        ]),
        detail: itemSpanLabel(item, today),
      };
    }
    case "planting": {
      const planned = item.milestone === "planned_transplant";
      return {
        context: join([
          CALENDAR_PLANTING_MILESTONE_LABELS[item.milestone],
          item.locationName,
        ]),
        detail: join([
          planned ? dueText(item.startDate, today) : null,
          item.plannedWindow ? `Window ${item.plannedWindow}` : null,
        ]),
        tentative: planned
          ? item.startDate < today
            ? "late"
            : item.startDate === today
              ? "today"
              : "future"
          : null,
      };
    }
    case "shipment":
      return shipmentCard(item, today);
    case "outing":
      return {
        context: join([OUTING_KIND_LABELS[item.outingKind], item.placeName]),
        detail: item.setCount > 0 ? countLabel(item.setCount, "set") : null,
      };
    case "event":
      return eventCard(item);
  }
}

export const calendarCardFor = (
  item: CalendarItem,
  today: string,
): CalendarCardText => ({ ...EMPTY_CARD, ...cardLines(item, today) });

/** A finished item list with its cards, on the household's today. */
export const withCalendarCards = (
  items: readonly CalendarItem[],
  today: string = householdLocalDate(),
): CalendarItem[] =>
  items.map((item) => ({ ...item, card: calendarCardFor(item, today) }));
