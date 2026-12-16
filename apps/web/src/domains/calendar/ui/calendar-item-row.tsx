import {
  type EntityCalendarItem,
  type CalendarItem,
  calendarItemLateDays,
} from "@cubby/schemas/calendar";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { cn } from "cn";
import type { CSSProperties } from "react";

import {
  calendarEventClass,
  calendarEventLabel,
  calendarEventStyle,
  calendarEventTitle,
} from "~/domains/calendar/ui/calendar-event-style";
import {
  type CalendarMoneyTone,
  calendarItemPresentation,
} from "~/domains/calendar/ui/calendar-kind-registry";
import { EntityCover } from "~/entity/components/entity-cover";
import { EntityIdentityMark } from "~/entity/components/entity-identity-mark";
import { useEntityDisplayImage } from "~/entity/entity-media/entity-display-images";
import { InheritedMarker } from "~/entity/fields/field-resolution";
import { formatCalendarDay } from "~/lib/date-format";
import { shiftPlainDate } from "~/lib/household-date";
import { useHouseholdToday } from "~/lib/use-household-today";
import { NotStartedIcon } from "~/ui/icons/not-started.gen";

type CalendarItemPresentationVariant = "card" | "row" | "line" | "brief";

const MONEY_TONE = {
  default: "text-foreground",
  muted: "text-muted-foreground",
  accent: "text-domain-purchases font-medium",
  warning: "text-warning-ink",
  destructive: "text-destructive",
  positive: "text-positive",
} satisfies Record<CalendarMoneyTone, string>;

type CardPersonMark = {
  id: string;
  name: string;
  role: "purchaser" | "beneficiary";
  inherited: boolean;
};

function cardPersonMarks(
  item: Extract<
    EntityCalendarItem,
    { kind: "expense" | "purchase" | "shipment" }
  >,
  showInherited: boolean,
): CardPersonMark[] {
  const marks: CardPersonMark[] = [];
  const seen = new Set<string>();
  if (
    (item.kind === "purchase" || item.kind === "shipment") &&
    item.purchaser
  ) {
    marks.push({
      id: item.purchaser.id,
      name: item.purchaser.name,
      role: "purchaser",
      inherited: item.purchaser.inherited,
    });
    seen.add(item.purchaser.id);
  }
  if (item.kind === "shipment") return marks;
  for (const party of item.spendingContext?.parties ?? []) {
    if (!showInherited && party.inherited) continue;
    if (seen.has(party.id)) continue;
    marks.push({
      id: party.id,
      name: party.name,
      role: "beneficiary",
      inherited: party.inherited,
    });
    seen.add(party.id);
  }
  return marks;
}

function CalendarBeneficiaries({
  item,
  compact = false,
  showInherited = false,
}: {
  item: EntityCalendarItem;
  compact?: boolean;
  showInherited?: boolean;
}) {
  if (
    item.kind !== "expense" &&
    item.kind !== "purchase" &&
    item.kind !== "shipment"
  )
    return null;
  // Show the effective purchaser on purchases plus every explicit beneficiary
  // who differs. Inherited beneficiary markers stay in the
  // inspector, and so does a pending "Waiting for Cubby" beneficiary status: a
  // placeholder in a calendar cell crowds out the amount (as on record captions).
  const marks = cardPersonMarks(item, showInherited);
  if (!marks.length) return null;
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center",
        compact
          ? "gap-0.5 [&_[data-slot=inherited-marker]_svg]:size-3"
          : "gap-1",
      )}
    >
      {marks.map((mark) => {
        const label =
          mark.role === "purchaser"
            ? `Bought by ${mark.name}`
            : `For ${mark.name}`;
        return (
          <span
            key={`${mark.role}:${mark.id}`}
            className={cn(
              "inline-flex shrink-0 items-center",
              compact ? "gap-0.5" : "gap-1",
            )}
            title={label}
          >
            <EntityIdentityMark
              entity="ledgerParty"
              id={mark.id}
              name={mark.name}
              displayImage={null}
              size={compact ? "compact" : "inline"}
            />
            <span className="sr-only">{label}</span>
            {showInherited && mark.inherited && <InheritedMarker />}
          </span>
        );
      })}
    </span>
  );
}

/**
 * The picture that leads a record: its own cover when its kind shows one
 * (a meal, a purchase's product, a parcel's contents), else nothing.
 */
function useCalendarItemImage(
  item: EntityCalendarItem,
  card: ReturnType<typeof calendarItemPresentation>["card"],
) {
  const resolvedImage = useEntityDisplayImage({
    entityKind: item.kind,
    entityId: item.id,
  });
  return card.image
    ? (resolvedImage ??
        fieldValueOf(item.source.fields.displayImages)?.[0] ??
        null)
    : null;
}

function calendarContextLead(
  contextMark: ReturnType<
    typeof calendarItemPresentation
  >["card"]["contextMark"],
  cardImageUrl: string | undefined,
  title: string,
) {
  if (!contextMark) return null;
  if (contextMark.image && contextMark.image.url !== cardImageUrl) {
    return (
      <span
        className="inline-flex shrink-0 items-center"
        title={contextMark.name}
        aria-label={contextMark.name}
      >
        <EntityCover
          images={[contextMark.image]}
          entity={contextMark.entity}
          size={12}
          placeholder="none"
          alt={contextMark.name}
        />
      </span>
    );
  }
  if (
    !contextMark.image &&
    !title.toLowerCase().includes(contextMark.name.toLowerCase())
  ) {
    return <span className="shrink-0">{contextMark.name}</span>;
  }
  return null;
}

const TENTATIVE_CARD_CLASS = {
  late: "rounded-chip border border-dashed border-warning/70 bg-warning-surface/35 pe-1.5",
  today:
    "rounded-chip border border-dashed border-hairline-strong/80 bg-well/40 pe-1.5",
  future:
    "rounded-chip border border-dashed border-border bg-transparent pe-1.5",
} as const;

/** The date a late record was due: a Task's last due day, an Expense's date. */
const dueDay = (item: EntityCalendarItem) =>
  formatCalendarDay(
    item.kind === "task"
      ? shiftPlainDate(item.endDateExclusive, -1)
      : item.startDate,
    "monthDay",
  );

/**
 * A grid record at a glance: its kind glyph tinted in the kind's colour, the
 * title, and the figure that matters (money, or how late it is). `brief` adds
 * one muted detail line. A late open Task or unpaid planned Expense reads in
 * terracotta, wherever it is drawn: on Today, or on its own past day.
 */
function CalendarItemGlance({
  item,
  brief,
}: {
  item: EntityCalendarItem;
  brief: boolean;
}) {
  const today = useHouseholdToday();
  const presentation = calendarItemPresentation(item, today);
  const { card, event, metadata } = presentation;
  const late = today ? calendarItemLateDays(item, today) : null;
  const image = useCalendarItemImage(item, card);
  // A grid line has room for one picture: the record's own, else the logo of
  // whoever carries it (a parcel's carrier), else the kind glyph.
  const picture =
    late === null ? (image ?? card.contextMark?.image ?? null) : null;
  const pictureEntity = image ? presentation.entity : card.contextMark?.entity;
  const Mark = card.mark;
  const done = item.kind === "task" && item.status === "done";
  const MoneyIcon = card.money?.icon;
  const trailing =
    late !== null ? (
      <span className="shrink-0 font-mono text-2xs whitespace-nowrap tabular-nums">
        {late}d<span className="ec-late-label"> late</span>
      </span>
    ) : card.money ? (
      <span
        title={card.money.text}
        className={cn(
          card.money.text.length > 4 && "ec-long-amount",
          "ec-item-amount inline-flex shrink-0 items-center gap-0.5 font-mono text-2xs whitespace-nowrap tabular-nums",
          MONEY_TONE[card.money.tone],
        )}
      >
        {MoneyIcon && <MoneyIcon className="size-2.5 shrink-0" aria-hidden />}
        <span>{card.money.text}</span>
        <span aria-hidden className="ec-amount-hint hidden">
          $
        </span>
      </span>
    ) : null;
  const detail =
    late !== null
      ? `Was due ${dueDay(item)}${
          card.money && item.kind === "expense" ? ` · ${card.money.text}` : ""
        }`
      : metadata;
  return (
    <span
      data-slot="calendar-item-glance"
      data-late={late !== null || undefined}
      className={cn(
        "flex min-w-0 flex-1 flex-col justify-center rounded-sm px-1",
        brief ? "min-h-9 py-0.5" : "h-5",
        late !== null && "bg-urgency-surface text-urgency",
      )}
    >
      <span className="flex min-w-0 items-center gap-1 text-xs leading-4">
        {picture && pictureEntity ? (
          <EntityCover
            images={[picture]}
            entity={pictureEntity}
            size={12}
            placeholder="none"
            alt=""
          />
        ) : (
          <Mark
            className="size-3 shrink-0"
            style={{ color: late !== null ? undefined : event.color }}
            aria-hidden={card.markLabel ? undefined : true}
            aria-label={card.markLabel}
            role={card.markLabel ? "img" : undefined}
          />
        )}
        <span
          className={cn(
            "min-w-0 flex-1 truncate",
            done && "text-muted-foreground line-through",
          )}
        >
          {item.title}
        </span>
        {trailing}
      </span>
      {brief && detail && (
        <span
          className={cn(
            "truncate ps-4 text-2xs leading-4",
            late === null && "text-muted-foreground",
          )}
        >
          {detail}
        </span>
      )}
    </span>
  );
}

/**
 * One calendar record. The card is up to three lines: mark and title; context
 * and money; then any record gap and detail, with the record's people. The row
 * is the same record on one line, for day lists and bars. Both draw the
 * record's 2px kind edge unless `edge` is false, as inside a tinted bar that
 * already carries the colour.
 */

function CalendarItemPresentation({
  item,
  variant,
  edge = true,
}: {
  item: CalendarItem;
  variant: CalendarItemPresentationVariant;
  edge?: boolean;
}) {
  if (item.kind === "event")
    return (
      <span
        title={calendarEventLabel(item)}
        className={cn(
          calendarEventClass,
          "block min-w-0 flex-1 truncate rounded-sm py-0.5 text-xs",
        )}
        style={calendarEventStyle(item)}
      >
        {calendarEventTitle(item)}
      </span>
    );
  if (variant === "line" || variant === "brief")
    return <CalendarItemGlance item={item} brief={variant === "brief"} />;
  return <CalendarItemCard item={item} variant={variant} edge={edge} />;
}

function CalendarItemCard({
  item,
  variant,
  edge,
}: {
  item: EntityCalendarItem;
  variant: "card" | "row";
  edge: boolean;
}) {
  const today = useHouseholdToday();
  const presentation = calendarItemPresentation(item, today);
  const { card, event } = presentation;
  const image = useCalendarItemImage(item, card);
  const Mark = card.mark;
  const mark = image ? (
    <EntityCover
      images={[image]}
      entity={presentation.entity}
      size={variant === "card" ? 12 : 14}
      placeholder="none"
      alt=""
    />
  ) : (
    <Mark
      className={cn(variant === "card" ? "size-3" : "size-3.5", "shrink-0")}
      aria-hidden={card.markLabel ? undefined : true}
      aria-label={card.markLabel}
      role={card.markLabel ? "img" : undefined}
    />
  );
  const MoneyIcon = card.money?.icon;
  const money = card.money && (
    <span
      className={cn(
        // A figure never truncates ("$2…" misreads); the title yields instead.
        "inline-flex shrink-0 items-center gap-0.5 font-mono whitespace-nowrap tabular-nums",
        variant === "card" ? "text-2xs" : "text-xs",
        MONEY_TONE[card.money.tone],
      )}
    >
      {MoneyIcon && <MoneyIcon className="size-2.5 shrink-0" aria-hidden />}
      {card.money.text}
    </span>
  );
  const contextLead = calendarContextLead(
    card.contextMark,
    image?.url,
    item.title,
  );
  const edgeProps = edge
    ? {
        className: cn("border-s-2 ps-1.5", event.dashed && "border-dashed"),
        style: { borderColor: event.color } satisfies CSSProperties,
      }
    : { className: undefined, style: undefined };

  if (variant === "row") {
    return (
      <span
        data-slot="calendar-item-row"
        className={cn(
          "flex min-w-0 flex-1 items-center gap-1",
          edgeProps.className,
        )}
        style={edgeProps.style}
      >
        {mark}
        <span className="min-w-0 truncate font-medium" title={item.title}>
          {item.title}
        </span>
        {/* Shrinks eight times faster than the title and leaves narrow columns. */}
        {(contextLead || card.context) && (
          <span
            className={cn(
              "inline-flex min-w-0 shrink-[8] items-center gap-1 truncate text-muted-foreground @max-[10rem]:hidden",
              card.contextMono && "font-mono tabular-nums",
            )}
            title={card.contextTitle ?? card.context ?? undefined}
          >
            {contextLead}
            {card.context && <span className="truncate">{card.context}</span>}
          </span>
        )}
        <span className="ms-auto flex shrink-0 items-center gap-1">
          <CalendarBeneficiaries item={item} compact />
          {money}
        </span>
      </span>
    );
  }

  // Three lines, each dropped when empty: the title, wrapping cleanly; context
  // beside the money/status; then any gap and the detail. The record's people
  // trail whichever line comes last.
  const people = <CalendarBeneficiaries item={item} compact />;
  const contextLine = Boolean(contextLead || card.context || money);
  const detailLine = Boolean(card.gap || card.detail);
  const tentativeClass = card.tentative
    ? TENTATIVE_CARD_CLASS[card.tentative]
    : undefined;
  // Tentative cards already wear a 1px dashed outer hairline; draw their kind
  // rail as a quiet inset bar so two dashed borders never collide on the left.
  const insetRail = Boolean(edge && card.tentative);
  // SAFETY: custom CSS property read by the inset rail pseudo-element.
  const cardStyle: CSSProperties | undefined = insetRail
    ? ({ "--cal-rail": event.color } as CSSProperties)
    : edge
      ? edgeProps.style
      : undefined;
  return (
    <span
      data-slot="calendar-item-card"
      data-tentative={card.tentative}
      className={cn(
        "@container flex min-w-0 flex-1 flex-col gap-px py-1 pe-0.5",
        tentativeClass,
        insetRail
          ? "relative ps-2.5 before:absolute before:inset-y-1 before:start-0.5 before:w-0.5 before:rounded-full before:bg-(--cal-rail) before:content-['']"
          : edge
            ? edgeProps.className
            : "ps-1",
      )}
      style={cardStyle}
    >
      <span className="flex min-w-0 items-start gap-1 text-xs leading-[15px]">
        <span className="flex h-[15px] shrink-0 items-center">{mark}</span>
        <span
          className={cn(
            "min-w-0 flex-1 font-medium text-pretty break-words",
            item.kind === "shipment" && "line-clamp-2",
          )}
          title={item.kind === "shipment" ? item.title : undefined}
        >
          {item.title}
        </span>
        {!contextLine && !detailLine && people}
      </span>
      {contextLine && (
        <span className="flex min-w-0 items-center gap-1 text-2xs text-muted-foreground">
          <span
            className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden"
            title={card.contextTitle ?? card.context ?? undefined}
          >
            {contextLead}
            {card.context && (
              <span
                className={cn(
                  card.contextMono
                    ? "shrink-0 font-mono whitespace-nowrap tabular-nums @max-[10.5rem]:hidden"
                    : "min-w-0 truncate",
                )}
              >
                {card.context}
              </span>
            )}
          </span>
          {money}
          {!detailLine && people}
        </span>
      )}
      {detailLine && (
        <span className="flex min-w-0 items-center gap-1 text-2xs text-muted-foreground">
          <span
            className="min-w-0 flex-1 truncate"
            title={[card.gap, card.detail].filter(Boolean).join(" · ")}
          >
            {card.gap && (
              <span className="text-warning-ink">
                <NotStartedIcon
                  className="me-0.5 inline size-2.5 align-[-1px]"
                  aria-hidden
                />
                {card.gap}
              </span>
            )}
            {card.gap && card.detail && " · "}
            {card.detail}
          </span>
          {people}
        </span>
      )}
    </span>
  );
}

export { CalendarItemPresentation };
