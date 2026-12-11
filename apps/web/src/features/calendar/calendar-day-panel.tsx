import {
  calendarItemKey,
  type CalendarDaySummary,
  type CalendarItem,
} from "@cubby/schemas/calendar";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { CircleDashedIcon } from "@phosphor-icons/react/dist/csr/CircleDashed";
import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import { cn } from "cn";
import { type CSSProperties, useState } from "react";

import { EntityCover } from "~/entity/components/entity-cover";
import { EntityIdentityMark } from "~/entity/components/entity-identity-mark";
import { MemberAvatar } from "~/entity/components/member-avatar";
import { useEntityDisplayImage } from "~/entity/entity-media/entity-display-images";
import { InheritedMarker } from "~/entity/fields/field-resolution";
import { formatCalendarDay } from "~/lib/date-format";
import { shiftPlainDate } from "~/lib/household-date";
import { formatCurrency } from "~/lib/number-format";
import { compactEstimateText } from "~/lib/nutrition-format";
import { Button } from "~/ui/primitives/button";
import { PrevNextButtons } from "~/ui/surfaces/prev-next-buttons";
import { SidePanel, SidePanelSection } from "~/ui/surfaces/side-panel";

import { isOngoingItem } from "./calendar-day-list";
import { KIND_ICONS } from "./calendar-icons";
import {
  type CalendarMoneyTone,
  calendarItemPresentation,
} from "./calendar-kind-registry";
import { householdCalendarDate } from "./calendar-period";

const CREATE_KINDS = ["meal", "task", "expense", "project"] as const;
export type CalendarCreatableKind = (typeof CREATE_KINDS)[number];

const CREATE_LABELS: Record<CalendarCreatableKind, string> = {
  meal: "Meal",
  task: "Task",
  expense: "Expense",
  project: "Project",
};

const MONEY_TONE: Record<CalendarMoneyTone, string> = {
  default: "text-foreground",
  muted: "text-muted-foreground",
  warning: "text-warning-ink",
  destructive: "text-destructive",
  positive: "text-positive",
};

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
  const shipments: CalendarItem[] = [];
  const tasks: CalendarItem[] = [];
  const garden: CalendarItem[] = [];

  for (const item of items) {
    if (isOngoingItem(item)) {
      ongoing.push(item);
      continue;
    }
    switch (item.kind) {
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

  spending.sort(
    (a, b) =>
      Math.abs(b.cost ?? 0) - Math.abs(a.cost ?? 0) ||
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
  if (tasks.length > 0)
    groups.push({ id: "tasks", label: "Tasks", items: tasks });
  if (garden.length > 0)
    groups.push({ id: "garden", label: "Garden", items: garden });

  return { groups, ongoing };
}

function daySummaryLine(
  items: readonly CalendarItem[],
  summary: CalendarDaySummary,
): string {
  const activeCount = items.filter((item) => !isOngoingItem(item)).length;
  if (items.length === 0) return "Nothing recorded or planned yet";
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
  if (deliveredCount > 0) parts.push(`${deliveredCount} delivered`);
  if (expectedCount > 0) parts.push(`${expectedCount} expected`);
  if (summary.taskCount)
    parts.push(
      `${summary.taskCount} ${summary.taskCount === 1 ? "task" : "tasks"}`,
    );
  if (
    summary.mealKcal.status !== "unavailable" &&
    summary.mealKcal.status !== "pending"
  ) {
    parts.push(`${compactEstimateText(summary.mealKcal, "kcal")} kcal`);
  }
  if (parts.length === 0) {
    return `${activeCount} ${activeCount === 1 ? "item" : "items"}`;
  }
  return parts.join(" · ");
}

function CalendarDayCardSecondaryLine({
  item,
  detail,
  context,
  cardImageUrl,
}: {
  item: CalendarItem;
  detail: string | null;
  context: string | null;
  cardImageUrl: string | undefined;
}) {
  if (item.kind !== "shipment") {
    const line = [detail, context].filter(Boolean).join(" · ") || null;
    if (!line) return null;
    return (
      <span className="line-clamp-1 pl-7 text-xs leading-4 text-muted-foreground">
        {line}
      </span>
    );
  }
  const showLogo = Boolean(
    item.carrierImage && item.carrierImage.url !== cardImageUrl,
  );
  const showCarrierText = Boolean(
    !item.carrierImage &&
    item.carrierName &&
    !item.title.toLowerCase().includes(item.carrierName.toLowerCase()),
  );
  if (!detail && !item.trackingNumber && !showLogo && !showCarrierText)
    return null;
  return (
    <span className="flex min-w-0 items-center gap-1.5 pl-7 text-xs leading-4 text-muted-foreground">
      {detail ? (
        <span className="shrink-0 font-medium text-foreground">{detail}</span>
      ) : null}
      {detail && (showLogo || showCarrierText || item.trackingNumber) ? (
        <span aria-hidden>·</span>
      ) : null}
      {showLogo && item.carrierImage && (
        <span
          className="inline-flex shrink-0 items-center"
          title={item.carrierName ?? undefined}
          aria-label={item.carrierName ?? undefined}
        >
          <EntityCover
            images={[item.carrierImage]}
            entity="vendor"
            size={14}
            placeholder="none"
            alt={item.carrierName ?? ""}
          />
        </span>
      )}
      {showCarrierText && <span className="shrink-0">{item.carrierName}</span>}
      {item.trackingNumber && (
        <span className="line-clamp-1 min-w-0 flex-1 font-mono tabular-nums">
          {item.trackingNumber}
        </span>
      )}
    </span>
  );
}

const DAY_CARD_TENTATIVE_CLASS = {
  late: "border-dashed border-warning/70 bg-warning-surface/35",
  today: "border-dashed bg-transparent",
  future: "border-dashed bg-transparent",
} as const;

/** Rich 3-line card for the docked Day Panel: identity+amount, substance/detail, attribution/status. */
function CalendarDayCard({
  item,
  today,
  onInspect,
}: {
  item: CalendarItem;
  today: string;
  onInspect: (item: CalendarItem) => void;
}) {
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

  // Line 3: attribution chips (purchaser / beneficiaries), quality gaps, or item metadata.
  const purchaser =
    item.kind === "purchase" || item.kind === "shipment"
      ? item.purchaser
      : null;
  const parties =
    item.kind === "expense" || item.kind === "purchase"
      ? (item.spendingContext?.parties ?? [])
      : [];
  const categories =
    item.kind === "expense" || item.kind === "purchase"
      ? (item.spendingContext?.spendingCategories ?? [])
      : [];
  const trailingBadges: string[] = [];
  if (item.kind === "purchase" && item.occurrence === "refund")
    trailingBadges.push("Refund");
  if (item.kind === "purchase" && item.basis === "settlement")
    trailingBadges.push("Card only");
  if (item.kind === "expense" && item.future) trailingBadges.push("Planned");
  if (item.kind === "shipment" && item.statusLabel && item.stage === "eta")
    trailingBadges.push(item.statusLabel);

  const hasLine3 =
    Boolean(purchaser) ||
    parties.length > 0 ||
    Boolean(card.gap) ||
    categories.length > 0 ||
    trailingBadges.length > 0;

  return (
    <button
      type="button"
      onClick={() => onInspect(item)}
      // SAFETY: custom CSS property for the kind accent rail.
      style={{ "--cal-rail": event.color } as CSSProperties}
      className={cn(
        "group flex w-full min-w-0 flex-col gap-1 rounded-sm border border-l-2 border-border/80 border-l-(--cal-rail) bg-card px-2.5 py-2 text-left transition-colors outline-none hover:bg-well/65 focus-visible:ring-2 focus-visible:ring-primary",
        card.tentative && DAY_CARD_TENTATIVE_CLASS[card.tentative],
        event.dashed && "border-l-dashed",
      )}
    >
      {/* Line 1: Identity mark + Title + Hero figure/status */}
      <span className="flex min-w-0 items-center gap-2">
        {image ? (
          <EntityIdentityMark
            entity={presentation.entity}
            id={item.id}
            name={item.title}
            displayImage={image}
            pixels={20}
          />
        ) : (
          <span className="flex size-5 shrink-0 items-center justify-center rounded-sm bg-well text-(--cal-rail)">
            <Mark className="size-3.5 shrink-0" aria-hidden />
          </span>
        )}
        <span className="min-w-0 flex-1 truncate text-[13px] leading-4 font-medium text-foreground-strong">
          {item.title}
        </span>
        {card.money ? (
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-0.5 font-mono text-xs font-semibold tabular-nums",
              MONEY_TONE[card.money.tone],
            )}
          >
            {MoneyIcon && <MoneyIcon className="size-3 shrink-0" aria-hidden />}
            {card.money.text}
          </span>
        ) : null}
      </span>

      {/* Line 2: Substance / receipt line / carrier / meal context */}
      <CalendarDayCardSecondaryLine
        item={item}
        detail={card.detail}
        context={card.context}
        cardImageUrl={image?.url}
      />

      {/* Line 3: Attribution, categories, status pills, or quality gap */}
      {hasLine3 ? (
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1 pl-7 text-[11px] leading-4 text-muted-foreground">
          {purchaser ? (
            <span className="inline-flex items-center gap-1 text-foreground">
              <MemberAvatar
                name={purchaser.name}
                ledgerPartyId={purchaser.id}
                size="pill"
              />
              <span className="truncate">{purchaser.name}</span>
            </span>
          ) : null}
          {parties.map((party) => (
            <span
              key={party.id}
              className="inline-flex items-center gap-1 rounded-chip border border-border/70 bg-background px-1.5 py-px text-2xs text-foreground"
            >
              <MemberAvatar
                name={party.name}
                ledgerPartyId={party.id}
                size="pill"
              />
              <span>{party.name}</span>
              {party.inherited ? (
                <InheritedMarker title={`${party.name} (inherited)`} />
              ) : null}
            </span>
          ))}
          {categories.slice(0, 2).map((category) => (
            <span
              key={category.id}
              className="inline-flex items-center gap-1 rounded-chip bg-well px-1.5 py-px text-2xs text-muted-foreground"
            >
              {category.emoji ? (
                <span aria-hidden>{category.emoji}</span>
              ) : null}
              <span className="truncate">{category.name}</span>
            </span>
          ))}
          {trailingBadges.map((badge) => (
            <span
              key={badge}
              className="rounded-chip border border-border/70 bg-well px-1.5 py-px text-2xs font-medium text-muted-foreground"
            >
              {badge}
            </span>
          ))}
          {card.gap ? (
            <span
              className="inline-flex min-w-0 items-center gap-1 text-warning-ink"
              title={card.gap}
            >
              <CircleDashedIcon className="size-3 shrink-0" aria-hidden />
              <span className="truncate">{card.gap}</span>
            </span>
          ) : null}
        </span>
      ) : null}
    </button>
  );
}

export function CalendarDayPanel({
  day,
  items,
  summary,
  today,
  onDayChange,
  onClose,
  onCreate,
  onInspect,
}: {
  day: string;
  items: readonly CalendarItem[];
  summary: CalendarDaySummary;
  today: string;
  onDayChange: (day: string) => void;
  onClose: () => void;
  onCreate: (kind: CalendarCreatableKind) => void;
  onInspect: (item: CalendarItem) => void;
}) {
  const [ongoingOpen, setOngoingOpen] = useState(false);
  const { groups, ongoing } = groupDayItems(items);
  const stepDay = (delta: -1 | 1) => onDayChange(shiftPlainDate(day, delta));

  return (
    <SidePanel
      label={formatCalendarDay(
        householdCalendarDate(day),
        "weekdayLongMonthDay",
      )}
      eyebrow={daySummaryLine(items, summary)}
      title={formatCalendarDay(
        householdCalendarDate(day),
        "weekdayLongMonthDay",
      )}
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
        <div className="mt-2 flex flex-wrap items-center gap-1">
          {CREATE_KINDS.map((kind) => {
            const Icon = KIND_ICONS[kind];
            return (
              <Button
                key={kind}
                type="button"
                size="xs"
                variant="outline"
                className="h-6 gap-1 px-2 text-xs"
                onClick={() => onCreate(kind)}
              >
                <PlusIcon className="size-3" />
                <Icon className="size-3" />
                {CREATE_LABELS[kind]}
              </Button>
            );
          })}
        </div>
      }
      onPrev={() => stepDay(-1)}
      onNext={() => stepDay(1)}
      onClose={onClose}
      closeLabel="Close day panel"
    >
      {groups.length === 0 && ongoing.length === 0 ? (
        <div className="px-4 py-8 text-center text-xs text-muted-foreground">
          Nothing planned or recorded for this day.
        </div>
      ) : (
        <div>
          {groups.map((group) => (
            <SidePanelSection
              key={group.id}
              title={
                <span className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                  <span>{group.label}</span>
                  <span className="font-mono font-normal tabular-nums">
                    {group.items.length}
                  </span>
                </span>
              }
              action={
                group.trailing ? (
                  <span className="font-mono text-xs font-medium text-foreground tabular-nums">
                    {group.trailing}
                  </span>
                ) : undefined
              }
            >
              <div className="flex flex-col gap-1.5 px-3 pb-3">
                {group.items.map((item) => (
                  <CalendarDayCard
                    key={calendarItemKey(item)}
                    item={item}
                    today={today}
                    onInspect={onInspect}
                  />
                ))}
              </div>
            </SidePanelSection>
          ))}
          {ongoing.length > 0 ? (
            <SidePanelSection
              title={
                <span className="text-xs font-medium text-muted-foreground">
                  {ongoing.length} ongoing
                </span>
              }
              open={ongoingOpen}
              onOpenChange={setOngoingOpen}
            >
              <div className="flex flex-col gap-1.5 px-3 pb-3">
                {ongoing.map((item) => (
                  <CalendarDayCard
                    key={calendarItemKey(item)}
                    item={item}
                    today={today}
                    onInspect={onInspect}
                  />
                ))}
              </div>
            </SidePanelSection>
          ) : null}
        </div>
      )}
    </SidePanel>
  );
}
