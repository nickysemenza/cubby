import {
  CALENDAR_PLANTING_MILESTONE_LABELS,
  type CalendarCardTone,
  calendarItemKey,
  type EntityCalendarItem,
  type CalendarItem,
} from "@cubby/schemas/calendar";
import { optionPhase } from "@cubby/schemas/entity-definitions/definition-constants";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { selectControlOptions } from "@cubby/schemas/select-control-options";
import { SUGGESTED_CATEGORY_LABEL } from "@cubby/schemas/spending-classification";
import { cn } from "cn";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useId,
  useState,
} from "react";

import { itemSpanLabel } from "~/domains/calendar/calendar-span";
import { EntityIdentityMark } from "~/entity/components/entity-identity-mark";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { MemberAvatar } from "~/entity/components/member-avatar";
import { useEntityDisplayImage } from "~/entity/entity-media/entity-display-images";
import { formatCalendarDay } from "~/lib/date-format";
import { shiftPlainDate } from "~/lib/household-date";
import { formatCount, formatPercent } from "~/lib/number-format";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import { MeterBar } from "~/ui/data-ink/meter-bar";
import {
  KindTag,
  OptionGlyph,
  optionGlyphName,
} from "~/ui/domain/option-glyph";
import { StateBadge } from "~/ui/domain/state-badge";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { OpenIcon } from "~/ui/icons/open.gen";
import { Badge, type BadgeVariant } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";

import {
  calendarEventClass,
  calendarEventLabel,
  calendarEventStyle,
  calendarEventTitle,
} from "./calendar-event-style";
import {
  CalendarKindGlyph,
  calendarItemPresentation,
} from "./calendar-kind-registry";

import "./calendar.css";

/** Money and status figures keep their meaning in Orchard's quieter inks. */
const MONEY_TONE: Record<CalendarCardTone, string> = {
  default: "text-foreground-strong",
  muted: "text-muted-foreground",
  accent: "text-domain-purchases",
  warning: "text-warning-ink",
  destructive: "text-destructive",
  positive: "text-positive",
};

type EntryCard = ReturnType<typeof calendarItemPresentation>["card"];
const joinDetails = (...parts: (string | null | undefined)[]) =>
  parts.filter(Boolean).join(" · ");

const badgeTone = {
  default: "secondary",
  muted: "secondary",
  accent: "info",
  warning: "warning",
  destructive: "destructive",
  positive: "positive",
} satisfies Record<CalendarCardTone, BadgeVariant>;

function EntryKindTag({
  option,
}: {
  option: NonNullable<EntryCard["kindOption"]>;
}) {
  if (!option.color) return <KindTag option={option} />;
  const glyph = optionGlyphName(option.glyph);
  return (
    <Badge
      size="sm"
      variant="secondary"
      style={{
        color: option.color,
        backgroundColor: `color-mix(in srgb, ${option.color} 12%, var(--brand-surface))`,
      }}
    >
      {glyph && <OptionGlyph name={glyph} />}
      {option.label}
    </Badge>
  );
}

function entrySubtitle(
  item: EntityCalendarItem,
  card: EntryCard,
  today: string,
  inOngoingSection: boolean,
) {
  switch (item.kind) {
    case "project":
      if (inOngoingSection) {
        const start = formatCalendarDay(item.startDate, "monthYear");
        const end = formatCalendarDay(
          shiftPlainDate(item.endDateExclusive, -1),
          "monthYear",
        );
        return start === end ? start : `${start} – ${end}`;
      }
      return (
        card.detail ?? formatCalendarDay(item.startDate, "weekdayMonthDay")
      );
    case "shipment":
      return (
        joinDetails(item.carrierName, item.etaWindow ?? card.context) ||
        formatCalendarDay(item.startDate, "weekdayMonthDay")
      );
    case "outing":
      return (
        item.placeName ??
        card.detail ??
        formatCalendarDay(item.startDate, "weekdayMonthDay")
      );
    default:
      return (
        joinDetails(card.detail, card.context) ||
        (itemSpanLabel(item, today || undefined) ??
          formatCalendarDay(item.startDate, "weekdayMonthDay"))
      );
  }
}

function EntryPerson({
  person,
}: {
  person: { id: string; name: string; inherited: boolean };
}) {
  return (
    <Badge size="sm" variant="outline">
      <MemberAvatar
        ledgerPartyId={person.id}
        name={person.name}
        size="compact"
      />
      {person.name}
      {person.inherited && " (inherited)"}
    </Badge>
  );
}

function EntryFlags({
  item,
  card,
  today,
}: {
  item: EntityCalendarItem;
  card: EntryCard;
  today: string;
}) {
  const planned = item.kind === "expense" && item.future;
  const overdue = planned && today && item.startDate < today;

  return (
    <>
      {planned && (
        <Badge size="sm" variant="warning">
          Planned
        </Badge>
      )}
      {overdue && (
        <Badge size="sm" variant="urgency">
          Overdue
        </Badge>
      )}
      {item.kind === "purchase" && item.occurrence === "refund" && (
        <Badge size="sm" variant="positive">
          Refund
        </Badge>
      )}
      {item.kind === "purchase" && item.basis === "settlement" && (
        <Badge size="sm" variant="secondary">
          Card only
        </Badge>
      )}
      {item.kind === "planting" && (
        <Badge
          size="sm"
          variant={
            item.milestone === "planned_transplant" ? "warning" : "secondary"
          }
        >
          {CALENDAR_PLANTING_MILESTONE_LABELS[item.milestone]}
        </Badge>
      )}
      {card.gap && (
        <Badge size="sm" variant="warning">
          {card.gap}
        </Badge>
      )}
    </>
  );
}

function EntryBody({
  item,
  card,
}: {
  item: EntityCalendarItem;
  card: EntryCard;
}) {
  switch (item.kind) {
    case "project":
      return null;
    case "task": {
      const projectName =
        item.assignedProjectName ?? item.projectName ?? undefined;
      return (
        <div className="flex flex-wrap items-center gap-1">
          {item.projectId ? (
            <EntityRefLink
              entity="project"
              id={item.projectId}
              name={projectName}
            />
          ) : (
            projectName
          )}
          {item.subjectProductId ? (
            <EntityRefLink
              entity="product"
              id={item.subjectProductId}
              name={item.subjectProductName ?? undefined}
            />
          ) : (
            item.subjectProductName
          )}
        </div>
      );
    }
    case "meal":
      return card.detail && <p>{card.detail}</p>;
    case "shipment":
      return (
        <>
          {(item.carrierName || item.trackingNumber) && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              {item.carrierName && (
                <span className="inline-flex items-center gap-1.5">
                  <EntityIdentityMark
                    entity="vendor"
                    id={item.carrierId ?? undefined}
                    name={item.carrierName}
                    displayImage={item.carrierImage}
                    pixels={18}
                  />
                  {item.carrierName}
                </span>
              )}
              {item.trackingNumber && (
                <span className="font-mono break-all text-muted-foreground tabular-nums">
                  {item.trackingNumber}
                </span>
              )}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-1">
            {item.purchaseId && (
              <EntityRefLink entity="purchase" id={item.purchaseId} />
            )}
            {item.purchaser && <EntryPerson person={item.purchaser} />}
          </div>
          {item.productNames.length > 0 && (
            <ul className="list-inside list-disc text-muted-foreground">
              {[...new Set(item.productNames)].map((name) => (
                <li key={name}>{name}</li>
              ))}
            </ul>
          )}
        </>
      );
    case "purchase":
    case "expense": {
      const context = item.spendingContext;
      const categories = context?.spendingCategories ?? [];
      const parties =
        context?.parties.filter(
          (person) =>
            item.kind !== "purchase" || person.id !== item.purchaser?.id,
        ) ?? [];
      const secondaryProjects = context?.projectNames.filter(
        (name) => item.kind !== "expense" || name !== item.projectName,
      );
      return (
        <>
          {item.kind === "purchase" && item.lines.length > 0 && (
            <ul
              aria-label="Receipt lines"
              className="divide-y divide-hairline-soft"
            >
              {item.lines.slice(0, 4).map((line) => (
                <li
                  key={line.id}
                  className="flex min-w-0 items-center gap-2 py-1"
                >
                  {line.productId ? (
                    <EntityRefLink
                      entity="product"
                      id={line.productId}
                      name={line.productName ?? line.name}
                      displayImage={line.productImage ?? undefined}
                      className="min-w-0"
                    />
                  ) : (
                    <span className="min-w-0 truncate" title={line.name}>
                      {line.name}
                    </span>
                  )}
                  {line.cost != null && (
                    <CurrencyValue
                      value={line.cost}
                      className="ms-auto shrink-0 font-mono"
                      interactive={false}
                    />
                  )}
                </li>
              ))}
              {item.lines.length > 4 && (
                <li className="pt-1 text-muted-foreground">
                  +{formatCount(item.lines.length - 4)} more
                </li>
              )}
            </ul>
          )}
          {categories.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {categories.map((category) => (
                <Badge key={category.id} size="sm" variant="secondary">
                  {category.emoji && <span aria-hidden>{category.emoji}</span>}
                  {category.name}
                  {category.amount != null && (
                    <CurrencyValue
                      value={category.amount}
                      interactive={false}
                      className="font-mono"
                    />
                  )}
                  {category.suggested && (
                    <span className="text-muted-foreground">
                      {SUGGESTED_CATEGORY_LABEL}
                    </span>
                  )}
                </Badge>
              ))}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-1">
            {item.kind === "expense" && (
              <>
                {item.projectId ? (
                  <EntityRefLink
                    entity="project"
                    id={item.projectId}
                    name={item.projectName ?? undefined}
                  />
                ) : (
                  item.projectName
                )}
                {item.productId ? (
                  <EntityRefLink
                    entity="product"
                    id={item.productId}
                    name={item.productName ?? undefined}
                  />
                ) : (
                  item.productName
                )}
              </>
            )}
            {secondaryProjects?.join(", ")}
            {item.kind === "purchase" && item.purchaser && (
              <EntryPerson person={item.purchaser} />
            )}
            {parties.map((person) => (
              <EntryPerson key={person.id} person={person} />
            ))}
          </div>
        </>
      );
    }
    case "planting":
      return (
        <div className="flex flex-wrap items-center gap-1">
          {item.locationId ? (
            <EntityRefLink
              entity="location"
              id={item.locationId}
              name={item.locationName ?? undefined}
            />
          ) : (
            item.locationName
          )}
          {item.plantId && <EntityRefLink entity="plant" id={item.plantId} />}
        </div>
      );
    case "outing":
      return (
        <div className="flex flex-wrap items-center gap-1.5">
          {item.placeId ? (
            <EntityRefLink
              entity="place"
              id={item.placeId}
              name={item.placeName ?? undefined}
            />
          ) : (
            item.placeName
          )}
          {card.detail && (
            <span className="font-mono tabular-nums">{card.detail}</span>
          )}
          {item.memberIds.map((id) => (
            <MemberAvatar key={id} ledgerPartyId={id} size="compact" />
          ))}
        </div>
      );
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
  inOngoingSection,
  onExpandedChange,
  onOpen,
}: {
  item: EntityCalendarItem;
  today: string;
  expanded: boolean;
  inOngoingSection: boolean;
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
  const emoji = item.kind === "project" && !image ? item.emoji : undefined;
  const money = card.money;
  const statusOption =
    item.kind === "project"
      ? selectControlOptions.projectStatus.find(
          ({ value }) => value === item.status,
        )
      : item.kind === "task"
        ? selectControlOptions.taskStatus.find(
            ({ value }) => value === item.status,
          )
        : undefined;
  const statusBadge = statusOption && (
    <StateBadge
      option={statusOption}
      phase={optionPhase(statusOption)}
      tone="quiet"
    />
  );
  const shipmentBadge = item.kind === "shipment" && money && (
    <Badge size="sm" variant={badgeTone[money.tone]}>
      <span aria-hidden className="size-1.5 rounded-full bg-current" />
      {money.text}
    </Badge>
  );
  const trade =
    item.kind === "task" || item.kind === "expense"
      ? fieldValueOf(item.source.fields.trade)
      : null;
  const mealType =
    item.kind === "meal" ? fieldValueOf(item.source.fields.mealType) : null;
  const kindOption =
    card.kindOption ??
    selectControlOptions.trade.find(({ value }) => value === trade) ??
    selectControlOptions.mealType.find(({ value }) => value === mealType);
  const kindTag =
    kindOption &&
    (card.kindOption ? (
      <EntryKindTag option={card.kindOption} />
    ) : (
      <KindTag option={kindOption} />
    ));
  const trailing =
    item.kind === "shipment"
      ? shipmentBadge
      : item.kind === "project"
        ? item.status === "not_started"
          ? statusBadge
          : (kindTag ?? statusBadge)
        : item.kind === "task"
          ? statusBadge
          : item.kind === "outing"
            ? kindTag
            : money && (
                <span
                  className={cn(
                    "shrink-0 font-mono text-xs tabular-nums",
                    MONEY_TONE[money.tone],
                  )}
                >
                  {money.text}
                </span>
              );
  const secondary = entrySubtitle(item, card, today, inOngoingSection);
  const progress =
    item.kind === "project" && item.taskProgress && item.taskProgress.total > 0
      ? item.taskProgress
      : null;

  return (
    <li
      data-slot="calendar-day-entry"
      data-expanded={expanded || undefined}
      data-tentative={card.tentative ?? undefined}
      className="min-w-0"
    >
      <button
        type="button"
        data-calendar-entry-toggle=""
        aria-expanded={expanded}
        aria-controls={expanded ? detailsId : undefined}
        onClick={() => onExpandedChange(!expanded)}
        onKeyDown={stepEntryFocus}
        className="group/entry flex w-full min-w-0 items-center gap-2 px-[var(--calendar-entry-inset,1rem)] py-1.5 text-start outline-none hover:bg-well/70 focus-visible:bg-well/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset pointer-coarse:min-h-11 pointer-coarse:py-2.5"
      >
        <EntityIdentityMark
          entity={item.kind}
          id={item.id}
          name={item.title}
          displayImage={image}
          emoji={emoji}
          pixels={26}
          fallback={
            <span
              className="flex size-full items-center justify-center rounded-chip"
              style={{
                backgroundColor: `color-mix(in srgb, ${card.kindOption?.color ?? event.color} 12%, var(--brand-surface))`,
              }}
            >
              <CalendarKindGlyph
                card={card}
                color={event.color}
                className="size-4"
              />
            </span>
          }
        />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-baseline gap-2">
            <span
              title={item.title}
              className={cn(
                "min-w-0 flex-1 truncate text-sm leading-4 font-medium text-foreground-strong",
                item.kind === "task" &&
                  item.status === "done" &&
                  "text-muted-foreground line-through decoration-hairline-strong",
              )}
            >
              {item.title}
            </span>
            {trailing}
          </span>
          {secondary ? (
            <span
              title={secondary}
              className="truncate font-mono text-2xs leading-4 text-muted-foreground tabular-nums"
            >
              {secondary}
            </span>
          ) : null}
        </span>
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "mt-0.5 size-3 shrink-0 text-muted-foreground opacity-0 transition-[rotate,opacity] duration-(--brand-motion-standard) ease-cozy group-hover/entry:opacity-100 group-focus-visible/entry:opacity-100 motion-reduce:transition-none pointer-coarse:opacity-100",
            expanded && "rotate-180 opacity-100",
          )}
        />
      </button>
      {expanded ? (
        <div
          id={detailsId}
          data-slot="calendar-day-entry-details"
          className="mx-[var(--calendar-entry-inset,1rem)] mb-2 flex min-w-0 flex-col gap-2 rounded-well border border-hairline-soft bg-canvas p-2.5 text-xs [&>div:empty]:hidden"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            {statusBadge}
            {shipmentBadge}
            {kindTag}
            <EntryFlags item={item} card={card} today={today} />
            {progress && (
              <span className="ms-auto font-mono text-2xs text-muted-foreground tabular-nums">
                {formatCount(progress.done)}/{formatCount(progress.total)} tasks
              </span>
            )}
          </div>
          <EntryBody item={item} card={card} />
          {(onOpen || progress) && (
            <div className="flex items-center justify-end gap-2">
              {progress && (
                <span className="me-auto flex min-w-0 items-center gap-2 font-mono text-2xs tabular-nums">
                  <MeterBar
                    value={progress.done}
                    max={progress.total}
                    size="xs"
                    className="w-16"
                    color={card.kindOption?.color}
                  />
                  {formatPercent(progress.done / progress.total, {
                    maximumFractionDigits: 0,
                  })}
                </span>
              )}
              {onOpen && (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => onOpen(item)}
                  aria-label={`Open ${item.title}`}
                >
                  Open
                  <OpenIcon className="size-3" aria-hidden />
                </Button>
              )}
            </div>
          )}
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
  inOngoingSection = false,
}: {
  items: readonly CalendarItem[];
  today: string;
  expansion: CalendarEntryExpansion;
  onOpen?: (item: CalendarItem) => void;
  /** Accessible name of the list ("Tasks", "On this day"). */
  label?: string;
  className?: string;
  inOngoingSection?: boolean;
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
            className="px-[var(--calendar-entry-inset,1rem)] py-1"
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
            inOngoingSection={inOngoingSection}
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
