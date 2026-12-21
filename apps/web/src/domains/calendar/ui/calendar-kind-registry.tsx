import {
  CALENDAR_PLANTING_MILESTONE_LABELS,
  type EntityCalendarItem,
  type EntityCalendarItemKind,
} from "@cubby/schemas/calendar";
import { calendarItemEvent } from "@cubby/schemas/calendar-kind-spec";
import { metadata as outingMetadata } from "@cubby/schemas/compiler/generated/entity-metadata/outing";
import { dataQuality } from "@cubby/schemas/data-quality-shape";
import type { DisplayImageSummary } from "@cubby/schemas/display-images";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  MEAL_KIND_LABELS,
  MEAL_TYPE_LABELS,
} from "@cubby/schemas/meal-classification";
import {
  hasKnownEstimate,
  type MeasureEstimate,
} from "@cubby/schemas/nutrition";
import { TRADE_LABELS, type Trade } from "@cubby/schemas/project";
import {
  PROJECT_STATUS_LABELS,
  type ProjectStatus,
} from "@cubby/schemas/project-fields";
import { selectControlOptions } from "@cubby/schemas/select-control-options";
import { SUGGESTED_CATEGORY_LABEL } from "@cubby/schemas/spending-classification";
import {
  TASK_STATUS_LABELS,
  type TaskStatus,
} from "@cubby/schemas/task-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { differenceInCalendarDays } from "date-fns";

import { mealTypeIcon } from "~/domains/meal/ui/meal-options";
import {
  matchesPurchaseTitle,
  partitionReceiptLines,
} from "~/domains/purchase/ui/purchase-receipt-lines";
import { compactTrackingNumber } from "~/domains/shipment/labels";
import {
  expenseCaptureRequest,
  mealCaptureRequest,
  projectCaptureRequest,
  taskCaptureRequest,
} from "~/entity/editing/editor-requests";
import type { EntityEditDialogRequest } from "~/entity/editing/entity-edit-dialog";
import { formatCurrency } from "~/lib/number-format";
import { compactCostText, compactEstimateText } from "~/lib/nutrition-format";
import { parsePlainDate } from "~/lib/plain-date";
import { OptionGlyph, optionGlyphName } from "~/ui/domain/option-glyph";
import type { Icon } from "~/ui/icon";
import { CheckIcon } from "~/ui/icons/check.gen";
import { InProgressIcon } from "~/ui/icons/in-progress.gen";
import { IncompleteIcon } from "~/ui/icons/incomplete.gen";
import { NotStartedIcon } from "~/ui/icons/not-started.gen";
import { PausedIcon } from "~/ui/icons/paused.gen";
import { SuccessIcon } from "~/ui/icons/success.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";

import { KIND_ICONS } from "./calendar-icons";
import { itemSpanLabel } from "./calendar-span";

type ItemOf<K extends EntityCalendarItemKind> = Extract<
  EntityCalendarItem,
  { kind: K }
>;

/** How an amount or status reads: planned spend in warning ink, overdue planned in destructive, refunds positive, active deliveries in accent. */
type CalendarMoneyTone =
  | "default"
  | "muted"
  | "accent"
  | "warning"
  | "destructive"
  | "positive";

/**
 * One event's card. Line 1 is the mark and the title, which wraps rather than
 * truncates; line 2 is context beside the money, which never truncates; line 3
 * is any record gap, then detail, then the record's people. Empty lines are
 * dropped.
 */
type CalendarCardLines = {
  /** The glyph shown when the record has no image, or always when `image` is false. */
  mark: Icon;
  /** Spoken with the mark when it carries meaning, such as a task's status. */
  markLabel?: string;
  /** Whether the record's display image replaces the glyph. */
  image: boolean;
  kindOption?: CalendarKindOption;
  money: { text: string; tone: CalendarMoneyTone; icon?: Icon } | null;
  context: string | null;
  /** Render `context` in SF Mono tabular numerals (e.g. tail-truncated tracking numbers). */
  contextMono?: boolean;
  /** Full un-truncated tooltip for `context` when compacted in narrow cells. */
  contextTitle?: string;
  /** Optional tiny brand mark shown beside `context` (e.g. carrier logo on shipments). */
  contextMark?: {
    entity: "vendor";
    id: string;
    name: string;
    image: DisplayImageSummary | null;
  } | null;
  /** Visual tentativeness for prospective delivery estimates. */
  tentative?: "future" | "today" | "late";
  detail: string | null;
  gap: string | null;
};

// This is intentionally a UI-layer registry: card lines and dynamic meal-slot
// glyphs are React presentation concerns. A kind's colour, dash and priority
// are data in `@cubby/schemas/calendar-kind-spec`, shared with the Apple
// client. `satisfies` makes a newly-added CalendarItem arm a compile-time
// registry decision rather than an accidental generic card.
type CalendarKindSpec<K extends EntityCalendarItemKind> = {
  // Optional: a kind with no calendar-originated creation flow (`planting`,
  // whose records only ever start from the generic plantings pages, not the
  // calendar) omits it entirely rather than supplying a throwing stub.
  // `CREATE_KINDS` in unified-calendar.tsx is the day-sheet's own creatable-kind
  // list and never includes such a kind, so `calendarItemCreateRequest` is
  // never called with one in practice.
  create?: (date?: string) => EntityEditDialogRequest;
  card: (item: ItemOf<K>, today: string) => CalendarCardLines;
};

const tradeLabel = (trade: Trade | null) =>
  trade === null ? null : TRADE_LABELS[trade];

const join = (parts: readonly (string | null | undefined | false)[]) =>
  parts.filter(Boolean).join(" · ") || null;

type SpendingItem = ItemOf<"expense"> | ItemOf<"purchase">;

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
function spendingContextText(item: SpendingItem): string | null {
  return join([
    spendingCategoryText(item),
    ...(item.spendingContext?.projectNames ?? []),
  ]);
}

/** The vendor as context, unless the title already names it. */
const vendorContext = (item: SpendingItem, vendor: string | null) =>
  vendor && vendor.trim().toLowerCase() !== item.title.trim().toLowerCase()
    ? vendor
    : null;

/** Money reads to the cent; a refund keeps a real minus as well as its colour. */
function spendingMoney(
  amount: number | null,
  tone: CalendarMoneyTone,
): CalendarCardLines["money"] {
  if (amount == null) return null;
  return {
    text:
      amount < 0
        ? `−${formatCurrency(Math.abs(amount))}`
        : formatCurrency(amount),
    tone: amount < 0 ? "positive" : tone,
  };
}

/** How far off a dated commitment is, for the ones a member still acts on. */
function dueText(date: string, today: string): string | null {
  if (!today) return null;
  const days = differenceInCalendarDays(
    parsePlainDate(date),
    parsePlainDate(today),
  );
  if (days < 0) return days === -1 ? "Overdue 1 day" : `Overdue ${-days} days`;
  if (days === 0) return "Due today";
  if (days === 1) return "Due tomorrow";
  return days <= 14 ? `Due in ${days} days` : null;
}

const plannedState = (item: ItemOf<"expense">, today: string) =>
  !item.future ? null : today && item.startDate < today ? "overdue" : "planned";

const STATUS_MARKS = {
  not_started: IncompleteIcon,
  planning: NotStartedIcon,
  later: NotStartedIcon,
  in_progress: InProgressIcon,
  blocked: PausedIcon,
  done: SuccessIcon,
} satisfies Record<TaskStatus | ProjectStatus, Icon>;

/** Compact trailing cost figure for calendar rows — never long prose that crushes titles. */
const compactCostEstimate = (estimate: MeasureEstimate): string | null => {
  if (!hasKnownEstimate(estimate)) return null;
  return compactCostText(estimate);
};

const compactKcalEstimate = (estimate: MeasureEstimate): string | null =>
  hasKnownEstimate(estimate)
    ? `${compactEstimateText(estimate, "kcal")} kcal`
    : null;

function qualityGap(item: ItemOf<"meal">): string | null {
  const gaps =
    dataQuality.safeParse(fieldValueOf(item.source.fields.dataQuality)).data
      ?.gaps ?? [];
  if (gaps.length === 0) return null;
  return countLabel(gaps.length, "gap");
}

type CalendarKindOption = { label: string; glyph?: string; color?: string };

export function CalendarKindGlyph({
  card,
  color,
  className,
}: {
  card: CalendarCardLines;
  color?: string;
  className: string;
}) {
  const glyph = optionGlyphName(card.kindOption?.glyph);
  if (glyph) {
    return (
      <OptionGlyph
        name={glyph}
        color={card.kindOption?.color}
        className={className}
      />
    );
  }
  const Mark = card.mark;
  return (
    <Mark
      className={className}
      style={{ color }}
      role={card.markLabel ? "img" : undefined}
      aria-label={card.markLabel}
      aria-hidden={card.markLabel ? undefined : true}
    />
  );
}

const outingKindOptions =
  outingMetadata.fields.fields.find((field) => field.key === "kind")?.control
    ?.options ?? [];

function projectKindOption(
  item: ItemOf<"project">,
): CalendarKindOption | undefined {
  const kind = fieldValueOf(item.source.fields.kind);
  const option = selectControlOptions.projectKind.find(
    ({ value }) => value === kind,
  );
  return option && { ...option, color: `var(--brand-${option.color})` };
}

const shipmentStatuses = {
  delivered: "Delivered",
  out_for_delivery: "Out for delivery",
  in_transit: "In transit",
  delayed: "Delayed",
  exception: "Delivery exception",
  pending: "Label created",
} satisfies Record<NonNullable<ItemOf<"shipment">["status"]>, string>;

export function calendarShipmentStatusKey(item: ItemOf<"shipment">) {
  if (item.status) return item.status;
  switch (item.statusLabel) {
    case "Delivered":
      return "delivered";
    case "Out for delivery":
      return "out_for_delivery";
    case "Delayed":
      return "delayed";
    case "Delivery attempt":
    case "Delivery exception":
    case "Exception":
      return "exception";
    case "In transit":
    case "With carrier":
    case "Shipped":
      return "in_transit";
    default:
      return "pending";
  }
}

const calendarKindRegistry = {
  meal: {
    create: (date) => mealCaptureRequest({ date }),
    card: (item) => {
      const mealType = fieldValueOf(item.source.fields.mealType);
      const mealKind = fieldValueOf(item.source.fields.mealKind);
      const cost = compactCostEstimate(item.mealTotals.cost);
      const title = item.title.trim().toLowerCase();
      return {
        mark: mealTypeIcon(mealType),
        image: true,
        money: cost ? { text: cost, tone: "muted" } : null,
        context: join([
          mealType ? MEAL_TYPE_LABELS[mealType] : null,
          mealKind && mealKind !== "cooked" ? MEAL_KIND_LABELS[mealKind] : null,
          compactKcalEstimate(item.mealTotals.kcal),
        ]),
        detail:
          (fieldValueOf(item.source.fields.recipeNames) ?? [])
            .filter((name) => name.trim().toLowerCase() !== title)
            .join(", ") || null,
        gap: qualityGap(item),
      };
    },
  },
  task: {
    create: (date) => taskCaptureRequest({ date }),
    card: (item, today) => ({
      mark: STATUS_MARKS[item.status],
      markLabel: TASK_STATUS_LABELS[item.status],
      image: false,
      money: null,
      context: join([
        item.assignedProjectName,
        tradeLabel(fieldValueOf(item.source.fields.trade)),
      ]),
      detail: join([
        itemSpanLabel(item, today || undefined) ??
          (item.status === "done" ? null : dueText(item.startDate, today)),
        item.subjectProductName,
      ]),
      gap: null,
    }),
  },
  expense: {
    create: (date) => expenseCaptureRequest({ date, future: true }),
    card: (item, today) => {
      const planned = plannedState(item, today);
      return {
        mark: KIND_ICONS.expense,
        image: true,
        money: spendingMoney(
          item.cost,
          planned === "overdue"
            ? "destructive"
            : planned
              ? "warning"
              : "default",
        ),
        context: join([planned && "Planned", spendingContextText(item)]),
        detail: planned
          ? dueText(item.startDate, today)
          : join([
              vendorContext(item, fieldValueOf(item.source.fields.vendor)),
              item.productName,
              tradeLabel(fieldValueOf(item.source.fields.trade)),
            ]),
        gap: null,
      };
    },
  },
  purchase: {
    card: (item) => {
      const { principal, adjustments } = partitionReceiptLines(item.lines);
      const [first, second, ...rest] = principal;
      let detail: string | null;
      if (principal.length === 0) {
        if (item.basis === "settlement") {
          detail = "Card only";
        } else if (adjustments.length > 0) {
          detail = join([
            `${adjustments.length} ${adjustments.length === 1 ? "line" : "lines"}`,
            adjustments[0]?.name,
          ]);
        } else {
          detail = vendorContext(item, item.vendor);
        }
      } else if (principal.length === 1 && first) {
        const label = first.productName ?? first.name;
        if (matchesPurchaseTitle(item.title, label)) {
          detail = item.basis === "settlement" ? "Card only" : null;
        } else {
          detail = label;
        }
      } else {
        detail = join([
          `${principal.length} items`,
          [first, second]
            .flatMap((line) => (line ? [line.productName ?? line.name] : []))
            .join(", ") + (rest.length ? ` +${rest.length}` : ""),
        ]);
      }
      return {
        mark: KIND_ICONS.purchase,
        image: true,
        money: spendingMoney(item.cost, "default"),
        context: join([
          item.occurrence === "refund" && "Refund",
          spendingContextText(item),
        ]),
        detail,
        gap: null,
      };
    },
  },
  project: {
    create: (date) => projectCaptureRequest({ date }),
    card: (item, today) => {
      const kindOption = projectKindOption(item);
      return {
        mark: KIND_ICONS.project,
        kindOption,
        image: true,
        money: null,
        context: join([PROJECT_STATUS_LABELS[item.status], kindOption?.label]),
        detail: itemSpanLabel(item, today || undefined),
        gap: null,
      };
    },
  },
  planting: {
    // No `create`: a planting only ever starts from the Garden surface — see
    // the optional-field note on `CalendarKindSpec.create`.
    card: (item) => ({
      mark: KIND_ICONS.planting,
      image: true,
      money: null,
      context: join([
        CALENDAR_PLANTING_MILESTONE_LABELS[item.milestone],
        item.locationName,
      ]),
      detail: item.plannedWindow ? `Window ${item.plannedWindow}` : null,
      gap: null,
    }),
  },
  shipment: {
    card: (item, today) => {
      const isEta = item.stage === "eta";
      const status = calendarShipmentStatusKey(item);
      const statusLabel =
        item.status && item.statusLabel !== "Delivery reported"
          ? shipmentStatuses[status]
          : item.statusLabel;
      const reportOnly = item.reportOnly;
      const isPastEta =
        isEta &&
        !reportOnly &&
        item.etaBounds?.until !== null &&
        Boolean(today && item.endDateExclusive <= today);
      const isTodayEta =
        isEta &&
        Boolean(
          today && item.startDate <= today && today < item.endDateExclusive,
        );
      const money: CalendarCardLines["money"] = !isEta
        ? {
            text: statusLabel ?? "Delivered",
            tone: "positive",
            icon: CheckIcon,
          }
        : status === "delayed" || status === "exception"
          ? { text: statusLabel ?? "Late", tone: "warning", icon: WarningIcon }
          : status === "out_for_delivery"
            ? { text: "Out for delivery", tone: "accent" }
            : isPastEta
              ? { text: "Late", tone: "warning", icon: WarningIcon }
              : isTodayEta ||
                  reportOnly ||
                  (item.status && status === "in_transit")
                ? {
                    text:
                      statusLabel && status !== "delivered"
                        ? statusLabel
                        : "Arriving today",
                    tone: "muted",
                  }
                : { text: "Expected", tone: "muted" };
      const tentative: CalendarCardLines["tentative"] =
        !isEta || (reportOnly && !isTodayEta)
          ? undefined
          : isPastEta
            ? "late"
            : isTodayEta
              ? "today"
              : "future";
      return {
        mark: KIND_ICONS.shipment,
        image: true,
        money,
        // Keep a 4-digit tail on narrow Week cards so it either fits whole or drops cleanly.
        context: compactTrackingNumber(item.trackingNumber, 4),
        contextMono: Boolean(item.trackingNumber),
        contextTitle: item.trackingNumber ?? undefined,
        contextMark:
          item.carrierId && item.carrierName
            ? {
                entity: "vendor",
                id: item.carrierId,
                name: item.carrierName,
                image: item.carrierImage,
              }
            : null,
        tentative,
        detail: isEta ? item.etaWindow : null,
        gap: null,
      };
    },
  },
  outing: {
    card: (item) => {
      const kindOption = outingKindOptions.find(
        ({ value }) => value === item.outingKind,
      );
      return {
        mark: KIND_ICONS.outing,
        kindOption,
        image: false,
        money: null,
        context: join([kindOption?.label, item.placeName]),
        detail: item.setCount > 0 ? countLabel(item.setCount, "set") : null,
        gap: null,
      };
    },
  },
} satisfies {
  [K in EntityCalendarItemKind]: CalendarKindSpec<K>;
};

function calendarItemPresentationFor<K extends EntityCalendarItemKind>(
  item: ItemOf<K>,
  spec: CalendarKindSpec<K>,
  today: string,
) {
  const card = spec.card(item, today);
  const event = calendarItemEvent(item, today);
  return {
    // The kind and the entity are the same thing here.
    entity: item.kind,
    card,
    /** Line 2 and line 3 as one string, for headers that show a single line. */
    metadata: join([card.context, card.detail]) ?? "",
    event: {
      /** The kind edge and bar tint: the record's domain hue, or its planned-spend state. */
      color: `var(--brand-${event.colorToken})`,
      /** Planned spend and delivery estimates draw a dashed edge. */
      dashed: event.dashed,
      priority: event.priority,
    },
  };
}

/** Entity items only: Google Calendar events have no entity card yet. */
function calendarItemPresentation(item: EntityCalendarItem, today = "") {
  switch (item.kind) {
    case "meal":
      return calendarItemPresentationFor(
        item,
        calendarKindRegistry.meal,
        today,
      );
    case "task":
      return calendarItemPresentationFor(
        item,
        calendarKindRegistry.task,
        today,
      );
    case "expense":
      return calendarItemPresentationFor(
        item,
        calendarKindRegistry.expense,
        today,
      );
    case "purchase":
      return calendarItemPresentationFor(
        item,
        calendarKindRegistry.purchase,
        today,
      );
    case "project":
      return calendarItemPresentationFor(
        item,
        calendarKindRegistry.project,
        today,
      );
    case "planting":
      return calendarItemPresentationFor(
        item,
        calendarKindRegistry.planting,
        today,
      );
    case "shipment":
      return calendarItemPresentationFor(
        item,
        calendarKindRegistry.shipment,
        today,
      );
    case "outing":
      return calendarItemPresentationFor(
        item,
        calendarKindRegistry.outing,
        today,
      );
  }
}

function calendarItemCreateRequest(
  kind: EntityCalendarItemKind,
  date?: string,
) {
  // SAFETY: indexing the registry by a union key yields a union of specs
  // whose `item` parameters are incompatible; only the `create` member is
  // needed, and every member's `create` is optional with this same shape.
  const { create } = calendarKindRegistry[kind] as {
    create?: (date?: string) => EntityEditDialogRequest;
  };
  if (!create) {
    // Callers only ever pass a kind from a creatable-kind list (e.g.
    // `CREATE_KINDS` in calendar-day-panel.tsx) — reaching here is a caller bug,
    // not a state a user action can trigger.
    throw new Error(`Calendar kind "${kind}" has no creation flow.`);
  }
  return create(date);
}

export type { CalendarMoneyTone };
export { calendarItemCreateRequest, calendarItemPresentation };
