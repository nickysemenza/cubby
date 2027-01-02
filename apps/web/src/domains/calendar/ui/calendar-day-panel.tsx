import {
  type CalendarDaySummary,
  type CalendarItem,
} from "@cubby/schemas/calendar";
import { type ReactNode, type RefObject, useRef, useState } from "react";

import { formatCalendarDay } from "~/lib/date-format";
import { useScopedHotkeys } from "~/lib/hooks/use-scoped-hotkeys";
import { shiftPlainDate } from "~/lib/household-date";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { compactEstimateText } from "~/lib/nutrition-format";
import { AddIcon } from "~/ui/icons/add.gen";
import { Button } from "~/ui/primitives/button";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { PrevNextButtons } from "~/ui/surfaces/prev-next-buttons";
import { SidePanel, SidePanelSection } from "~/ui/surfaces/side-panel";

import {
  CalendarDayEntryList,
  type CalendarEntryExpansion,
  useCalendarEntryExpansion,
} from "./calendar-day-entry";
import { useCalendarPeekClose } from "./calendar-day-interaction";
import { isOngoingItem } from "./calendar-day-list";
import { KIND_ICONS } from "./calendar-icons";
import {
  CALENDAR_CREATABLE_KINDS,
  type CalendarCreatableKind,
} from "./calendar-kind-registry";
import { householdCalendarDate } from "./calendar-period";

export type { CalendarCreatableKind } from "./calendar-kind-registry";

const CREATE_LABELS: Record<CalendarCreatableKind, string> = {
  meal: "Meal",
  task: "Task",
  expense: "Expense",
  project: "Project",
};

/** Urgency order for deliveries in the day drawer: active trucks first, delivered last. */
function shipmentUrgencyRank(
  item: Extract<CalendarItem, { kind: "shipment" }>,
): number {
  if (item.stage === "delivered") return 4;
  switch (item.status) {
    case "out_for_delivery":
      return 0;
    case "delayed":
    case "exception":
      return 1;
    case "in_transit":
      return 2;
    case "delivered":
      return 4;
    case "pending":
    case undefined:
      return 3;
  }
}

interface DayGroup {
  id: string;
  label: string;
  trailing?: string;
  items: CalendarItem[];
}

function groupDayItems(items: readonly CalendarItem[]): {
  groups: DayGroup[];
  ongoing: CalendarItem[];
} {
  const ongoing: CalendarItem[] = [];
  const meals: CalendarItem[] = [];
  const spending: Extract<CalendarItem, { kind: "expense" | "purchase" }>[] =
    [];
  const shipments: Extract<CalendarItem, { kind: "shipment" }>[] = [];
  const tasks: CalendarItem[] = [];
  const garden: CalendarItem[] = [];
  const outings: Extract<CalendarItem, { kind: "outing" }>[] = [];
  const events: Extract<CalendarItem, { kind: "event" }>[] = [];

  for (const item of items) {
    if (
      item.kind !== "event" &&
      item.kind !== "outing" &&
      isOngoingItem(item)
    ) {
      ongoing.push(item);
      continue;
    }
    switch (item.kind) {
      case "event":
        events.push(item);
        break;
      case "outing":
        outings.push(item);
        break;
      case "meal":
        meals.push(item);
        break;
      case "purchase":
      case "expense":
        spending.push(item);
        break;
      case "shipment":
        shipments.push(item);
        break;
      case "task":
      case "project":
        tasks.push(item);
        break;
      case "planting":
        garden.push(item);
        break;
    }
  }

  events.sort(
    (a, b) =>
      Number(a.allDay) - Number(b.allDay) ||
      (a.startAt && b.startAt
        ? Date.parse(a.startAt) - Date.parse(b.startAt)
        : 0),
  );
  const spendingSortAmount = (
    item: Extract<CalendarItem, { kind: "expense" | "purchase" }>,
  ): number =>
    item.kind === "purchase"
      ? (item.cost ?? item.ledgerAmount)
      : (item.cost ?? 0);
  spending.sort(
    (a, b) =>
      Math.abs(spendingSortAmount(b)) - Math.abs(spendingSortAmount(a)) ||
      a.title.localeCompare(b.title),
  );
  shipments.sort(
    (a, b) =>
      shipmentUrgencyRank(a) - shipmentUrgencyRank(b) ||
      a.title.localeCompare(b.title),
  );

  const spendingTotal = spending.reduce(
    (sum, item) =>
      sum +
      (item.kind === "purchase"
        ? item.ledgerAmount
        : item.kind === "expense" && !item.future
          ? (item.cost ?? 0)
          : 0),
    0,
  );

  const groups: DayGroup[] = [];
  if (tasks.length > 0)
    groups.push({ id: "tasks", label: "Tasks", items: tasks });
  if (meals.length > 0)
    groups.push({ id: "meals", label: "Meals", items: meals });
  if (spending.length > 0)
    groups.push({
      id: "spending",
      label: "Spending",
      trailing: spendingTotal ? formatCurrency(spendingTotal) : undefined,
      items: spending,
    });
  if (shipments.length > 0)
    groups.push({
      id: "shipments",
      label: "Deliveries",
      items: shipments,
    });
  if (outings.length > 0)
    groups.unshift({ id: "outings", label: "Outings", items: outings });
  if (events.length > 0)
    groups.unshift({ id: "events", label: "Events", items: events });
  if (garden.length > 0)
    groups.push({ id: "garden", label: "Garden", items: garden });

  return { groups, ongoing };
}

export function LateOverflowNotice({ count }: { count?: number }) {
  if (!count) return null;
  return (
    <p className="shrink-0 px-2 py-1 text-xs text-urgency">
      {formatCount(count)} more overdue{" "}
      {count === 1 ? "item was" : "items were"} left out across the household,
      before member filters.
    </p>
  );
}

function daySummaryLine(
  items: readonly CalendarItem[],
  summary: CalendarDaySummary,
  ordersMine?: boolean,
): string {
  const activeCount = items.filter((item) => !isOngoingItem(item)).length;
  if (items.length === 0)
    return ordersMine
      ? "Nothing shown (your orders only)"
      : "Nothing recorded or planned yet";
  const parts: string[] = [];
  if (summary.actualSpend)
    parts.push(`${formatCurrency(summary.actualSpend)} spent`);
  if (summary.plannedSpend)
    parts.push(`${formatCurrency(summary.plannedSpend)} planned`);
  const deliveredCount = items.filter(
    (item) => item.kind === "shipment" && item.stage === "delivered",
  ).length;
  const expectedCount = items.filter(
    (item) => item.kind === "shipment" && item.stage === "eta",
  ).length;
  if (deliveredCount > 0)
    parts.push(`${formatCount(deliveredCount)} delivered`);
  if (expectedCount > 0) parts.push(`${formatCount(expectedCount)} expected`);
  if (summary.taskCount)
    parts.push(
      `${formatCount(summary.taskCount)} ${summary.taskCount === 1 ? "task" : "tasks"}`,
    );
  if (
    summary.mealKcal.status !== "unavailable" &&
    summary.mealKcal.status !== "pending"
  ) {
    parts.push(`${compactEstimateText(summary.mealKcal, "kcal")} kcal`);
  }
  if (parts.length === 0) {
    if (activeCount > 0) {
      return `${formatCount(activeCount)} ${activeCount === 1 ? "item" : "items"}`;
    }
    return `${formatCount(items.length)} ongoing`;
  }
  return parts.join(" · ");
}

/** ←/→ step the day while focus is in the day's panel (J/K work anywhere). */
function useStepKeys(
  scope: RefObject<HTMLElement | null>,
  onStep: (delta: -1 | 1) => void,
) {
  useScopedHotkeys(
    (event) => {
      if (event.shiftKey) return false;
      const delta =
        event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
      if (delta === 0) return false;
      // The resize grip and tab lists keep their own arrows.
      if (
        event.target instanceof Element &&
        event.target.closest("[role=separator], [role=tablist], [role=slider]")
      )
        return false;
      onStep(delta);
      return true;
    },
    { scopeRef: scope },
  );
}

/** A group's heading: a small-caps label and its count, money to the right. */
function GroupTitle({ label, count }: { label: string; count: number }) {
  return (
    <span className="flex items-baseline gap-1.5 text-2xs font-semibold tracking-[0.06em] text-muted-foreground uppercase">
      <span>{label}</span>
      <span className="font-mono font-normal tracking-normal tabular-nums">
        {formatCount(count)}
      </span>
    </span>
  );
}

function DayGroups({
  items,
  today,
  onInspect,
}: {
  items: readonly CalendarItem[];
  today: string;
  onInspect: (item: CalendarItem) => void;
}) {
  const [ongoingOpen, setOngoingOpen] = useState(false);
  const expansion = useCalendarEntryExpansion();
  const { groups, ongoing } = groupDayItems(items);
  return (
    <div data-calendar-entry-scope="" data-slot="calendar-day-groups">
      {groups.map((group) => (
        <SidePanelSection
          key={group.id}
          title={<GroupTitle label={group.label} count={group.items.length} />}
          action={
            group.trailing ? (
              <span className="font-mono text-xs font-medium text-foreground-strong tabular-nums">
                {group.trailing}
              </span>
            ) : undefined
          }
        >
          <CalendarDayEntryList
            items={group.items}
            today={today}
            expansion={expansion}
            onOpen={onInspect}
            label={group.label}
            className="pb-1.5"
          />
        </SidePanelSection>
      ))}
      {ongoing.length > 0 ? (
        <SidePanelSection
          title={<GroupTitle label="Ongoing" count={ongoing.length} />}
          open={ongoingOpen}
          onOpenChange={setOngoingOpen}
        >
          <CalendarDayEntryList
            items={ongoing}
            today={today}
            expansion={expansion}
            onOpen={onInspect}
            label="Ongoing"
            inOngoingSection
            className="pb-1.5"
          />
        </SidePanelSection>
      ) : null}
    </div>
  );
}

/** What the panel says while its day reads, or when the read fails. */
export type CalendarPanelStatus =
  | { kind: "ready" }
  | { kind: "loading" }
  | {
      kind: "error";
      error?: unknown;
      isRetrying?: boolean;
      onRetry: () => void;
    };

function PanelStatus({
  status,
  empty,
}: {
  status: CalendarPanelStatus;
  empty: string;
}) {
  if (status.kind === "loading")
    return (
      <output className="block px-4 py-8 text-center text-xs text-muted-foreground">
        Loading…
      </output>
    );
  if (status.kind === "error")
    return (
      <InlineLoadFailure
        error={status.error ?? new Error("Could not load this day.")}
        title="this day"
        onRetry={status.onRetry}
        isRetrying={status.isRetrying}
        className="px-4 py-6"
      />
    );
  return (
    <div className="px-4 py-8 text-center text-xs text-muted-foreground">
      {empty}
    </div>
  );
}

/**
 * The inspector's root for one day: what the day holds, grouped, with Add
 * actions. A record opens as the next level (`Dec 11 › Meal`); J/K and ←/→
 * step the day.
 */
export function CalendarDayPanel({
  day,
  items,
  summary,
  today,
  lateOverflow,
  ordersMine,
  status = { kind: "ready" },
  onDayChange,
  onClose,
  onCreate,
  onInspect,
}: {
  day: string;
  items: readonly CalendarItem[];
  summary: CalendarDaySummary;
  today: string;
  lateOverflow?: number;
  ordersMine?: boolean;
  status?: CalendarPanelStatus;
  onDayChange: (day: string) => void;
  onClose: () => void;
  onCreate: (kind: CalendarCreatableKind) => void;
  onInspect: (item: CalendarItem) => void;
}) {
  const stepDay = (delta: -1 | 1) => onDayChange(shiftPlainDate(day, delta));
  const dayLabel = formatCalendarDay(
    householdCalendarDate(day),
    "weekdayLongMonthDay",
  );
  const scope = useRef<HTMLDivElement>(null);
  useStepKeys(scope, stepDay);

  return (
    <div ref={scope} className="contents">
      <SidePanel
        label={dayLabel}
        eyebrow={
          status.kind === "ready"
            ? daySummaryLine(items, summary, ordersMine)
            : undefined
        }
        title={dayLabel}
        actions={
          <PrevNextButtons
            previous={{
              label: "Previous day",
              onClick: () => stepDay(-1),
              shortcut: "K",
            }}
            next={{
              label: "Next day",
              onClick: () => stepDay(1),
              shortcut: "J",
            }}
            compact
          />
        }
        headerRow={
          <fieldset className="mt-1.5 flex flex-wrap items-center gap-0.5 pointer-coarse:gap-1">
            <legend className="sr-only">Add to this day</legend>
            <AddIcon
              className="me-0.5 size-3 text-muted-foreground"
              aria-hidden
            />
            {CALENDAR_CREATABLE_KINDS.map((kind) => {
              const Icon = KIND_ICONS[kind];
              return (
                <Button
                  key={kind}
                  type="button"
                  size="xs"
                  variant="ghost"
                  mobileSize="touch"
                  aria-label={`Add ${CREATE_LABELS[kind]}`}
                  className="min-h-6 gap-1 px-1.5 text-xs text-muted-foreground hover:text-foreground-strong pointer-coarse:min-h-11"
                  onClick={() => onCreate(kind)}
                >
                  <Icon className="size-3" aria-hidden />
                  {CREATE_LABELS[kind]}
                </Button>
              );
            })}
          </fieldset>
        }
        onPrev={() => stepDay(-1)}
        onNext={() => stepDay(1)}
        onClose={onClose}
        closeLabel="Close day panel"
      >
        <LateOverflowNotice count={lateOverflow} />
        {status.kind !== "ready" || items.length === 0 ? (
          <PanelStatus
            status={status}
            empty={
              ordersMine
                ? "Nothing shown for this day with orders set to Mine."
                : "Nothing planned or recorded for this day."
            }
          />
        ) : (
          <DayGroups items={items} today={today} onInspect={onInspect} />
        )}
      </SidePanel>
    </div>
  );
}

/**
 * A dragged range opened as a list: each day that holds anything, in order,
 * under its date. Records open as the next level, as from a day.
 */
export function CalendarRangePanel({
  title,
  summaryLine,
  days,
  today,
  lateOverflow,
  ordersMine,
  status = { kind: "ready" },
  headerRow,
  onClose,
  onInspect,
}: {
  title: string;
  summaryLine?: string;
  /** The range's own actions, under its title. */
  headerRow?: ReactNode;
  days: readonly { day: string; items: readonly CalendarItem[] }[];
  today: string;
  lateOverflow?: number;
  ordersMine?: boolean;
  status?: CalendarPanelStatus;
  onClose: () => void;
  onInspect: (item: CalendarItem) => void;
}) {
  const filled = days.filter((entry) => entry.items.length > 0);
  const expansion = useCalendarEntryExpansion();
  return (
    <SidePanel
      label={`${title} list`}
      eyebrow={status.kind === "ready" ? summaryLine : undefined}
      title={title}
      headerRow={headerRow}
      onClose={onClose}
      closeLabel="Close range"
    >
      <LateOverflowNotice count={lateOverflow} />
      {status.kind !== "ready" || filled.length === 0 ? (
        <PanelStatus
          status={status}
          empty={
            ordersMine
              ? "Nothing shown on these days with orders set to Mine."
              : "Nothing planned or recorded on these days."
          }
        />
      ) : (
        <div data-calendar-entry-scope="">
          {filled.map(({ day, items }) => (
            <SidePanelSection
              key={day}
              title={
                <span className="text-xs font-semibold text-foreground-strong">
                  {formatCalendarDay(
                    householdCalendarDate(day),
                    "weekdayMonthDay",
                  )}
                </span>
              }
            >
              <CalendarDayEntryList
                items={items}
                today={today}
                expansion={expansion}
                onOpen={onInspect}
                className="pb-1.5"
              />
            </SidePanelSection>
          ))}
        </div>
      )}
    </SidePanel>
  );
}

/**
 * A day's floating preview (Space on a day, or a date elsewhere): its summary
 * line, then every record as a line that expands in place. Open closes the
 * preview and shows the full record; Enter on the day itself opens the day.
 */
export function CalendarDayPeekBody({
  items,
  summary,
  today,
  ordersMine,
  onOpen,
  lateOverflow,
  expansion: hostExpansion,
}: {
  items: readonly CalendarItem[];
  summary: CalendarDaySummary;
  today: string;
  ordersMine?: boolean;
  /** Opens the full record; absent, entries only expand. */
  onOpen?: (item: CalendarItem) => void;
  /** Kept by a host that re-renders the body (a popover); else its own. */
  lateOverflow?: number;
  expansion?: CalendarEntryExpansion;
}) {
  const ownExpansion = useCalendarEntryExpansion();
  const expansion = hostExpansion ?? ownExpansion;
  const closePeek = useCalendarPeekClose();
  return (
    <div
      data-calendar-entry-scope=""
      data-slot="calendar-day-preview"
      className="flex min-w-0 flex-col gap-1.5"
    >
      <p className="text-xs text-muted-foreground">
        {daySummaryLine(items, summary, ordersMine)}
      </p>
      <LateOverflowNotice count={lateOverflow} />
      {items.length > 0 ? (
        <CalendarDayEntryList
          items={items}
          today={today}
          expansion={expansion}
          label="On this day"
          className="-mx-3.5 border-y border-hairline-soft [--calendar-entry-inset:0.875rem]"
          onOpen={
            onOpen
              ? (item) => {
                  closePeek?.();
                  onOpen(item);
                }
              : undefined
          }
        />
      ) : null}
    </div>
  );
}
