import type { CalendarItem } from "@cubby/schemas/calendar";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { CircleDashedIcon } from "@phosphor-icons/react/dist/csr/CircleDashed";
import { cn } from "cn";
import type { CSSProperties } from "react";

import { EntityCover } from "~/entity/components/entity-cover";
import { EntityIdentityMark } from "~/entity/components/entity-identity-mark";
import { useEntityDisplayImage } from "~/entity/entity-media/entity-display-images";
import { InheritedMarker } from "~/entity/fields/field-resolution";
import { useHouseholdToday } from "~/lib/use-household-today";
import { FieldValueMark } from "~/ui/machinery/value-mark";

import {
  type CalendarMoneyTone,
  calendarItemPresentation,
} from "./calendar-kind-registry";

type CalendarItemPresentationVariant = "card" | "row";

const MONEY_TONE = {
  default: "text-foreground",
  muted: "text-muted-foreground",
  warning: "text-warning-ink",
  destructive: "text-destructive",
  positive: "text-positive",
} satisfies Record<CalendarMoneyTone, string>;

const MAX_CARD_AVATARS = 2;

type CardPersonMark = {
  id: string;
  name: string;
  role: "purchaser" | "beneficiary";
  inherited: boolean;
};

function cardPersonMarks(
  item: Extract<CalendarItem, { kind: "expense" | "purchase" }>,
  showInherited: boolean,
): CardPersonMark[] {
  const marks: CardPersonMark[] = [];
  const seen = new Set<string>();
  if (item.kind === "purchase" && item.purchaser) {
    marks.push({
      id: item.purchaser.id,
      name: item.purchaser.name,
      role: "purchaser",
      inherited: item.purchaser.inherited,
    });
    seen.add(item.purchaser.id);
  }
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
  return marks.slice(0, MAX_CARD_AVATARS);
}

function CalendarBeneficiaries({
  item,
  compact = false,
  showInherited = false,
}: {
  item: CalendarItem;
  compact?: boolean;
  showInherited?: boolean;
}) {
  if (item.kind !== "expense" && item.kind !== "purchase") return null;
  // Show the effective purchaser on purchases plus any explicit beneficiary
  // who differs (up to two avatars). Inherited beneficiary markers stay in the inspector.
  const marks = cardPersonMarks(item, showInherited);
  const sources = item.spendingContext?.beneficiarySources ?? [];
  const envelopes = sources.map(
    (source) => source.fields.effectiveBeneficiaries,
  );
  const status =
    envelopes.find((envelope) => envelope.result.kind === "missing") ??
    envelopes.find(
      (envelope) =>
        envelope.result.kind === "cached" &&
        envelope.result.freshness === "stale",
    );
  if (!marks.length && !status) return null;
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center",
        compact
          ? "gap-0.5 [&_[data-slot=inherited-marker]_svg]:size-3"
          : "gap-1",
      )}
    >
      {status ? (
        <FieldValueMark envelope={status}>{null}</FieldValueMark>
      ) : null}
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

/** A spending record's amount in its money tone, for headers outside the card. */
function CalendarItemAmount({
  item,
  className,
}: {
  item: CalendarItem;
  className?: string;
}) {
  const today = useHouseholdToday();
  if (item.kind !== "expense" && item.kind !== "purchase") return null;
  const { money } = calendarItemPresentation(item, today).card;
  if (!money) return null;
  return (
    <span
      className={cn(
        "shrink-0 font-mono tabular-nums",
        MONEY_TONE[money.tone],
        className,
      )}
    >
      {money.text}
    </span>
  );
}

/**
 * One calendar record. The card is three lines: mark, title and money; then
 * context; then detail and any record gap. The row is the same record on one
 * line, for day lists and bars. Both draw the record's 2px kind edge unless
 * `edge` is false, as inside a tinted bar that already carries the colour.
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
  const today = useHouseholdToday();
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
  const mark = image ? (
    <EntityCover
      images={[image]}
      entity={presentation.entity}
      size={14}
      placeholder="none"
      alt=""
    />
  ) : (
    <Mark
      className="size-3.5 shrink-0"
      aria-hidden={card.markLabel ? undefined : true}
      aria-label={card.markLabel}
      role={card.markLabel ? "img" : undefined}
    />
  );
  const money = card.money && (
    <span
      className={cn(
        "font-mono text-xs tabular-nums",
        // A card's figure may be a range ("$4.20–$12.50"); it yields to the
        // title in a narrow cell instead of pushing the title to zero width.
        variant === "card" ? "min-w-0 truncate" : "shrink-0",
        MONEY_TONE[card.money.tone],
      )}
    >
      {card.money.text}
    </span>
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
        {card.context && (
          <span
            className="min-w-0 shrink-[8] truncate text-muted-foreground @max-[10rem]:hidden"
            title={card.context}
          >
            {card.context}
          </span>
        )}
        <span className="ms-auto flex shrink-0 items-center gap-1">
          <CalendarBeneficiaries item={item} compact />
          {money}
        </span>
      </span>
    );
  }

  return (
    <span
      data-slot="calendar-item-card"
      className={cn(
        "flex min-w-0 flex-1 flex-col py-px pe-1",
        edge ? edgeProps.className : "ps-1",
      )}
      style={edgeProps.style}
    >
      <span className="flex min-w-0 items-center gap-1 text-sm leading-4">
        {mark}
        <span
          className="min-w-[min(4rem,100%)] flex-1 truncate font-medium"
          title={item.title}
        >
          {item.title}
        </span>
        {!card.context && <CalendarBeneficiaries item={item} compact />}
        {money}
      </span>
      {card.context && (
        <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate" title={card.context}>
            {card.context}
          </span>
          <CalendarBeneficiaries item={item} compact />
        </span>
      )}
      {(card.gap || card.detail) && (
        <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
          {card.gap && (
            <span
              className="flex min-w-0 shrink items-center gap-0.5 text-warning-ink"
              title={card.gap}
            >
              <CircleDashedIcon className="size-3 shrink-0" aria-hidden />
              <span className="truncate">{card.gap}</span>
            </span>
          )}
          {card.detail && (
            <span className="min-w-0 flex-1 truncate" title={card.detail}>
              {card.detail}
            </span>
          )}
        </span>
      )}
    </span>
  );
}

const itemMetadata = (item: CalendarItem): string =>
  calendarItemPresentation(item).metadata;

/** A phone agenda line: the card, a touch target tall. */
const calendarItemTriggerClassName =
  "flex min-h-11 w-full items-center border-b px-2 py-1.5 text-left outline-none last:border-b-0 hover:bg-well/50 focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-inset md:min-h-0";

/** A line in a day list: the record's row, a touch target tall on phones. */
const calendarDayLineClassName =
  "flex min-h-11 w-full min-w-0 items-center rounded-sm px-2 text-left text-xs outline-none hover:bg-well focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-inset md:min-h-7";

export {
  calendarDayLineClassName,
  CalendarItemAmount,
  CalendarItemPresentation,
  calendarItemTriggerClassName,
  itemMetadata,
};
