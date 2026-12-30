import {
  type CalendarCardTone,
  type EntityCalendarItem,
  type CalendarItem,
  calendarItemLateDays,
} from "@cubby/schemas/calendar";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { cn } from "cn";
import type { CSSProperties } from "react";

import { EntityIdentityMark } from "~/entity/components/entity-identity-mark";
import { useEntityDisplayImage } from "~/entity/entity-media/entity-display-images";
import { formatCalendarDay } from "~/lib/date-format";
import { shiftPlainDate } from "~/lib/household-date";
import { useHouseholdToday } from "~/lib/use-household-today";
import { NotStartedIcon } from "~/ui/icons/not-started.gen";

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

type CalendarItemPresentationVariant = "card" | "line" | "brief";

const MONEY_TONE = {
  default: "text-foreground",
  muted: "text-muted-foreground",
  accent: "text-domain-purchases font-medium",
  warning: "text-warning-ink",
  destructive: "text-destructive",
  positive: "text-positive",
} satisfies Record<CalendarCardTone, string>;

function CalendarMoney({
  money,
  glance = false,
}: {
  money: NonNullable<
    ReturnType<typeof calendarItemPresentation>["card"]["money"]
  >;
  glance?: boolean;
}) {
  const Icon = money.icon;
  return (
    <span
      title={glance ? money.text : undefined}
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5 font-mono text-2xs whitespace-nowrap tabular-nums",
        MONEY_TONE[money.tone],
        glance && "ec-item-amount",
        glance && money.text.length > 4 && "ec-long-amount",
      )}
    >
      {Icon && <Icon className="size-2.5 shrink-0" aria-hidden />}
      {glance ? (
        <>
          <span>{money.text}</span>
          <span aria-hidden className="ec-amount-hint hidden">
            $
          </span>
        </>
      ) : (
        money.text
      )}
    </span>
  );
}

type CardPersonMark = {
  id: string;
  name: string;
  role: "purchaser" | "beneficiary";
};

function cardPersonMarks(
  item: Extract<
    EntityCalendarItem,
    { kind: "expense" | "purchase" | "shipment" }
  >,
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
    });
    seen.add(item.purchaser.id);
  }
  if (item.kind === "shipment") return marks;
  for (const party of item.spendingContext?.parties ?? []) {
    if (party.inherited) continue;
    if (seen.has(party.id)) continue;
    marks.push({
      id: party.id,
      name: party.name,
      role: "beneficiary",
    });
    seen.add(party.id);
  }
  return marks;
}

function CalendarBeneficiaries({ item }: { item: EntityCalendarItem }) {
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
  const marks = cardPersonMarks(item);
  if (!marks.length) return null;
  return (
    <span className="inline-flex shrink-0 items-center gap-0.5">
      {marks.map((mark) => {
        const label =
          mark.role === "purchaser"
            ? `Bought by ${mark.name}`
            : `For ${mark.name}`;
        return (
          <span
            key={`${mark.role}:${mark.id}`}
            className="inline-flex shrink-0 items-center gap-0.5"
            title={label}
          >
            <EntityIdentityMark
              entity="ledgerParty"
              id={mark.id}
              name={mark.name}
              displayImage={null}
              size="compact"
            />
            <span className="sr-only">{label}</span>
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
        <EntityIdentityMark
          displayImage={contextMark.image}
          entity={contextMark.entity}
          name={contextMark.name}
          pixels={12}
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
  const today = useHouseholdToday() ?? "";
  const presentation = calendarItemPresentation(item, today);
  const { card, event, metadata } = presentation;
  const late = today ? calendarItemLateDays(item, today) : null;
  const image = useCalendarItemImage(item, card);
  // A grid line has room for one picture: the record's own, else the logo of
  // whoever carries it (a parcel's carrier), else the kind glyph.
  const picture =
    late === null ? (image ?? card.contextMark?.image ?? null) : null;
  const pictureEntity = image ? item.kind : card.contextMark?.entity;
  const emoji = item.kind === "project" && !image ? item.emoji : undefined;
  const done = item.kind === "task" && item.status === "done";
  const trailing =
    late !== null ? (
      <span className="shrink-0 font-mono text-2xs whitespace-nowrap tabular-nums">
        {late}d<span className="ec-late-label"> late</span>
      </span>
    ) : card.money ? (
      <CalendarMoney money={card.money} glance />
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
        {picture || emoji ? (
          <EntityIdentityMark
            displayImage={picture}
            entity={pictureEntity ?? item.kind}
            emoji={emoji}
            pixels={12}
          />
        ) : (
          <CalendarKindGlyph
            card={card}
            className="size-3 shrink-0"
            color={late !== null ? undefined : event.color}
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
 * is the same record on one line, for day lists and bars.
 */

function CalendarItemPresentation({
  item,
  variant,
}: {
  item: CalendarItem;
  variant: CalendarItemPresentationVariant;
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
  return <CalendarItemCard item={item} />;
}

function CalendarItemCard({ item }: { item: EntityCalendarItem }) {
  const today = useHouseholdToday() ?? "";
  const presentation = calendarItemPresentation(item, today);
  const { card, event } = presentation;
  const image = useCalendarItemImage(item, card);
  const emoji = item.kind === "project" && !image ? item.emoji : undefined;
  const mark =
    image || emoji ? (
      <EntityIdentityMark
        displayImage={image}
        entity={item.kind}
        emoji={emoji}
        pixels={12}
      />
    ) : (
      <CalendarKindGlyph card={card} className="size-3 shrink-0" />
    );
  // The figure stays whole and the title yields space.
  const money = card.money && <CalendarMoney money={card.money} />;
  const contextLead = calendarContextLead(
    card.contextMark,
    image?.url,
    item.title,
  );
  // Three lines, each dropped when empty: the title, wrapping cleanly; context
  // beside the money/status; then any gap and the detail. The record's people
  // trail whichever line comes last.
  const people = <CalendarBeneficiaries item={item} />;
  const contextLine = Boolean(contextLead || card.context || money);
  const detailLine = Boolean(card.gap || card.detail);
  const tentativeClass = card.tentative
    ? TENTATIVE_CARD_CLASS[card.tentative]
    : undefined;
  // Tentative cards already wear a 1px dashed outer hairline; draw their kind
  // rail as a quiet inset bar so two dashed borders never collide on the left.
  const insetRail = Boolean(card.tentative);
  // SAFETY: custom CSS property read by the inset rail pseudo-element.
  const cardStyle: CSSProperties = insetRail
    ? ({ "--cal-rail": event.color } as CSSProperties)
    : { borderColor: event.color };
  return (
    <span
      data-slot="calendar-item-card"
      data-tentative={card.tentative ?? undefined}
      className={cn(
        "@container flex min-w-0 flex-1 flex-col gap-px py-1 pe-0.5",
        tentativeClass,
        insetRail
          ? "relative ps-2.5 before:absolute before:inset-y-1 before:start-0.5 before:w-0.5 before:rounded-full before:bg-(--cal-rail) before:content-['']"
          : cn("border-s-2 ps-1.5", event.dashed && "border-dashed"),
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
            title={card.contextFull ?? card.context ?? undefined}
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
