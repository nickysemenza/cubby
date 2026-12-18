import {
  CALENDAR_PLANTING_MILESTONE_LABELS,
  calendarItemKey,
  type EntityCalendarItem,
  type CalendarItem,
} from "@cubby/schemas/calendar";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { OUTING_KIND_LABELS } from "@cubby/schemas/outing-fields";
import { TRADE_LABELS } from "@cubby/schemas/project";
import { PROJECT_STATUS_LABELS } from "@cubby/schemas/project-fields";
import { TASK_STATUS_LABELS } from "@cubby/schemas/task-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { cn } from "cn";
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useId,
  useState,
} from "react";

import { EntityIdentityMark } from "~/entity/components/entity-identity-mark";
import { useEntityDisplayImage } from "~/entity/entity-media/entity-display-images";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCurrency } from "~/lib/number-format";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { NotStartedIcon } from "~/ui/icons/not-started.gen";
import { OpenIcon } from "~/ui/icons/open.gen";

import {
  calendarEventClass,
  calendarEventLabel,
  calendarEventStyle,
  calendarEventTitle,
} from "./calendar-event-style";
import {
  type CalendarMoneyTone,
  calendarItemPresentation,
} from "./calendar-kind-registry";
import { itemSpanLabel } from "./calendar-span";

import "./calendar.css";

/** Money and status figures keep their meaning in Orchard's quieter inks. */
const MONEY_TONE: Record<CalendarMoneyTone, string> = {
  default: "text-foreground-strong",
  muted: "text-muted-foreground",
  accent: "text-domain-purchases",
  warning: "text-warning-ink",
  destructive: "text-destructive",
  positive: "text-positive",
};

/** One labelled fact in an entry's expanded details. */
type EntryFact = {
  label: string;
  value: ReactNode;
  mono?: boolean;
  tone?: "warning";
};

const dayLabel = (day: string) => formatCalendarDay(day, "weekdayMonthDay");

/** The item's days: its span when it crosses days, else its one day. */
const whenLabel = (item: EntityCalendarItem, today: string) =>
  itemSpanLabel(item, today || undefined) ?? dayLabel(item.startDate);

const present = (
  fact: EntryFact | null | false | undefined,
): fact is EntryFact => !!fact && fact.value != null && fact.value !== "";

/**
 * What an entry says once expanded. Tasks carry the most: status, when,
 * project, subject and trade, so a member can read a task without leaving
 * the day. Every kind keeps its money, people and any record gap.
 */
function entryFacts(item: EntityCalendarItem, today: string): EntryFact[] {
  const { card } = calendarItemPresentation(item, today);
  const gap: EntryFact | null = card.gap
    ? { label: "Needs", value: card.gap, tone: "warning" }
    : null;
  switch (item.kind) {
    case "task": {
      const trade = fieldValueOf(item.source.fields.trade);
      return [
        { label: "Status", value: TASK_STATUS_LABELS[item.status] },
        { label: "Due", value: whenLabel(item, today) },
        {
          label: "Project",
          value: item.assignedProjectName ?? item.projectName,
        },
        { label: "For", value: item.subjectProductName },
        { label: "Trade", value: trade ? TRADE_LABELS[trade] : null },
        gap,
      ].filter(present);
    }
    case "project":
      return [
        { label: "Status", value: PROJECT_STATUS_LABELS[item.status] },
        { label: "When", value: whenLabel(item, today) },
        gap,
      ].filter(present);
    case "meal":
      return [
        { label: "Meal", value: card.context },
        { label: "Recipes", value: card.detail },
        card.money && { label: "Cost", value: card.money.text, mono: true },
        gap,
      ].filter(present);
    case "expense":
    case "purchase": {
      const context = item.spendingContext;
      const categories = context?.spendingCategories ?? [];
      const badges = [
        item.kind === "expense" && item.future ? "Planned" : null,
        item.kind === "purchase" && item.occurrence === "refund"
          ? "Refund"
          : null,
        item.kind === "purchase" && item.basis === "settlement"
          ? "Card only"
          : null,
      ].filter(Boolean);
      return [
        card.money && { label: "Amount", value: card.money.text, mono: true },
        { label: "When", value: whenLabel(item, today) },
        categories.length > 0 && {
          label: categories.length === 1 ? "Category" : "Categories",
          value: (
            <span className="flex flex-col">
              {categories.map((category) => (
                <span
                  key={category.id}
                  className="flex min-w-0 items-baseline justify-between gap-2"
                >
                  <span className="truncate">
                    {category.emoji ? `${category.emoji} ` : ""}
                    {category.name}
                  </span>
                  {category.amount !== null && categories.length > 1 ? (
                    <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                      {formatCurrency(category.amount)}
                    </span>
                  ) : null}
                </span>
              ))}
            </span>
          ),
        },
        {
          label: "Projects",
          value: context?.projectNames.join(", ") || null,
        },
        {
          label: "For",
          value:
            context?.parties
              .map((party) =>
                party.inherited ? `${party.name} (inherited)` : party.name,
              )
              .join(", ") || null,
        },
        item.kind === "purchase" && {
          label: "Paid by",
          value: item.purchaser?.name ?? null,
        },
        { label: "Status", value: badges.join(" · ") || null },
        gap,
      ].filter(present);
    }
    case "shipment":
      return [
        { label: "Status", value: item.statusLabel },
        { label: "Carrier", value: item.carrierName },
        { label: "Tracking", value: item.trackingNumber, mono: true },
        { label: "Ordered by", value: item.purchaser?.name ?? null },
        gap,
      ].filter(present);
    case "planting":
      return [
        {
          label: "Milestone",
          value: CALENDAR_PLANTING_MILESTONE_LABELS[item.milestone],
        },
        { label: "Details", value: card.detail ?? card.context },
        gap,
      ].filter(present);
    case "outing":
      return [
        { label: "Kind", value: OUTING_KIND_LABELS[item.outingKind] },
        { label: "Place", value: item.placeName },
        {
          label: "Sets",
          value: item.setCount > 0 ? countLabel(item.setCount, "set") : null,
        },
        gap,
      ].filter(present);
  }
}

/** ↑/↓ walk the entries' toggles inside one scope (a day, a peek, a preview). */
function stepEntryFocus(event: ReactKeyboardEvent<HTMLElement>) {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
  const scope =
    event.currentTarget.closest("[data-calendar-entry-scope]") ??
    event.currentTarget.closest("ul");
  if (!scope) return;
  const toggles = [
    ...scope.querySelectorAll<HTMLElement>("[data-calendar-entry-toggle]"),
  ];
  const index = toggles.indexOf(event.currentTarget);
  const next = toggles[index + (event.key === "ArrowDown" ? 1 : -1)];
  if (!next) return;
  event.preventDefault();
  next.focus();
}

/**
 * One record in a day: a compact line that expands in place to its details,
 * with Open for the full record. Click or Enter on the line toggles it; Open
 * is its own button, so the full record is always one deliberate step away.
 */
function CalendarDayEntry({
  item,
  today,
  expanded,
  onExpandedChange,
  onOpen,
}: {
  item: EntityCalendarItem;
  today: string;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  /** Opens the full record; absent, the entry only expands. */
  onOpen?: (item: EntityCalendarItem) => void;
}) {
  const detailsId = useId();
  const resolvedImage = useEntityDisplayImage({
    entityKind: item.kind,
    entityId: item.id,
  });
  const presentation = calendarItemPresentation(item, today);
  const { card, event } = presentation;
  const image = card.image
    ? (resolvedImage ??
      fieldValueOf(item.source.fields.displayImages)?.[0] ??
      null)
    : null;
  const Mark = card.mark;
  const MoneyIcon = card.money?.icon;
  const secondary =
    [card.detail, card.context].filter(Boolean).join(" · ") || null;
  const facts = expanded ? entryFacts(item, today) : [];

  return (
    <li
      data-slot="calendar-day-entry"
      data-expanded={expanded || undefined}
      data-tentative={card.tentative}
      // SAFETY: custom CSS property; the kind's colour tints the entry's glyph.
      style={{ "--cal-rail": event.color } as CSSProperties}
      className="min-w-0"
    >
      <button
        type="button"
        data-calendar-entry-toggle=""
        aria-expanded={expanded}
        aria-controls={expanded ? detailsId : undefined}
        onClick={() => onExpandedChange(!expanded)}
        onKeyDown={stepEntryFocus}
        className="group/entry flex w-full min-w-0 items-start gap-2 px-[var(--calendar-entry-inset,1rem)] py-1.5 text-start outline-none hover:bg-well/70 focus-visible:bg-well/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset pointer-coarse:min-h-11 pointer-coarse:py-2.5"
      >
        <span className="flex size-4 shrink-0 items-center justify-center pt-px">
          {image ? (
            <EntityIdentityMark
              entity={presentation.entity}
              id={item.id}
              name={item.title}
              displayImage={image}
              pixels={16}
            />
          ) : (
            <Mark
              className="size-3.5 shrink-0 text-(--cal-rail)"
              aria-label={card.markLabel}
              aria-hidden={card.markLabel ? undefined : true}
            />
          )}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-baseline gap-2">
            <span
              className={cn(
                "min-w-0 flex-1 truncate text-[13px] leading-4 font-medium text-foreground-strong",
                item.kind === "task" &&
                  item.status === "done" &&
                  "text-muted-foreground line-through decoration-hairline-strong",
              )}
            >
              {item.title}
            </span>
            {card.money ? (
              <span
                className={cn(
                  "inline-flex shrink-0 items-center gap-0.5 font-mono text-xs leading-4 tabular-nums",
                  MONEY_TONE[card.money.tone],
                )}
              >
                {MoneyIcon && (
                  <MoneyIcon className="size-3 shrink-0" aria-hidden />
                )}
                {card.money.text}
              </span>
            ) : null}
          </span>
          {secondary ? (
            <span className="truncate text-2xs leading-4 text-muted-foreground">
              {secondary}
            </span>
          ) : null}
        </span>
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "mt-0.5 size-3 shrink-0 text-muted-foreground opacity-0 transition-[rotate,opacity] duration-(--brand-motion-standard) group-hover/entry:opacity-100 group-focus-visible/entry:opacity-100 pointer-coarse:opacity-100",
            expanded && "rotate-180 opacity-100",
          )}
        />
      </button>
      {expanded ? (
        <div
          id={detailsId}
          data-slot="calendar-day-entry-details"
          className="flex min-w-0 flex-col gap-2 ps-[calc(var(--calendar-entry-inset,1rem)+1.5rem)] pe-[var(--calendar-entry-inset,1rem)] pt-0.5 pb-2.5"
        >
          {facts.length > 0 ? (
            <dl className="grid min-w-0 grid-cols-[4.75rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs leading-4">
              {facts.map((fact) => (
                <div key={fact.label} className="contents">
                  <dt className="text-muted-foreground">{fact.label}</dt>
                  <dd
                    className={cn(
                      "min-w-0 text-foreground",
                      fact.mono && "font-mono tabular-nums",
                      fact.tone === "warning" &&
                        "inline-flex items-center gap-1 text-warning-ink",
                    )}
                  >
                    {fact.tone === "warning" ? (
                      <NotStartedIcon className="size-3 shrink-0" aria-hidden />
                    ) : null}
                    {fact.value}
                  </dd>
                </div>
              ))}
            </dl>
          ) : null}
          {onOpen ? (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => onOpen(item)}
                aria-label={`Open ${item.title}`}
                className="inline-flex h-6 items-center gap-1 rounded-sm border border-hairline-strong bg-card px-2 text-xs font-medium text-foreground-strong outline-none hover:border-primary/50 hover:text-primary focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:h-9 pointer-coarse:px-3"
              >
                Open
                <OpenIcon className="size-3" aria-hidden />
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/** Which one entry is open across a surface's lists: one at a time. */
export function useCalendarEntryExpansion() {
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  return {
    isExpanded: (item: EntityCalendarItem) =>
      expandedKey === calendarItemKey(item),
    setExpanded: (item: EntityCalendarItem, expanded: boolean) =>
      setExpandedKey(expanded ? calendarItemKey(item) : null),
  };
}
export type CalendarEntryExpansion = ReturnType<
  typeof useCalendarEntryExpansion
>;

/** A run of entries under thin rules. */

export function CalendarDayEntryList({
  items,
  today,
  expansion,
  onOpen,
  label,
  className,
}: {
  items: readonly CalendarItem[];
  today: string;
  expansion: CalendarEntryExpansion;
  onOpen?: (item: CalendarItem) => void;
  /** Accessible name of the list ("Tasks", "On this day"). */
  label?: string;
  className?: string;
}) {
  return (
    <ul
      aria-label={label}
      className={cn(
        "flex min-w-0 flex-col divide-y divide-hairline-soft",
        className,
      )}
    >
      {items.map((item) =>
        item.kind === "event" ? (
          <li
            key={calendarItemKey(item)}
            className="px-[var(--calendar-entry-inset,0.75rem)] py-1"
          >
            {onOpen ? (
              <button
                type="button"
                className={cn(
                  calendarEventClass,
                  "block w-full rounded-sm py-2 text-start text-xs hover:underline focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11",
                )}
                style={calendarEventStyle(item)}
                title={calendarEventLabel(item)}
                aria-label={calendarEventLabel(item)}
                data-calendar-entry-toggle=""
                onKeyDown={stepEntryFocus}
                onClick={() => onOpen(item)}
              >
                {calendarEventTitle(item)}
              </button>
            ) : (
              <p
                className={cn(calendarEventClass, "rounded-sm py-2 text-xs")}
                style={calendarEventStyle(item)}
                title={calendarEventLabel(item)}
              >
                {calendarEventTitle(item)}
              </p>
            )}
          </li>
        ) : (
          <CalendarDayEntry
            key={calendarItemKey(item)}
            item={item}
            today={today}
            expanded={expansion.isExpanded(item)}
            onExpandedChange={(expanded) =>
              expansion.setExpanded(item, expanded)
            }
            onOpen={onOpen}
          />
        ),
      )}
    </ul>
  );
}
