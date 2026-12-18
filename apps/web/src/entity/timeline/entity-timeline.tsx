import { entitySchema } from "@cubby/schemas/entity";
import {
  ENTITY_TIMELINE_DEFAULT_PAGE_SIZE,
  type EntityTimelineEvent,
  type EntityTimelineGroup,
  type EntityTimelineMeta,
  type EntityTimelineOrder,
  type EntityTimelineOut,
  type EntityTimelineRow,
} from "@cubby/schemas/entity-timeline";
import { useQuery } from "@tanstack/react-query";
import { cn } from "cn";
import { type ReactNode, useId, useMemo, useState } from "react";

import { EntityRouteLink } from "~/entity/components/entity-ref-link";
import { entityDetailLink, isShortcodeRoutedEntity } from "~/entity/entities";
import {
  type EntityTimelineFiltersByEntity,
  entityTimelineFor,
  type EntityTimelineParams,
  type EntityTimelineWindowByEntity,
} from "~/entity/entity-timeline";
import type { TimelineEntity } from "~/entity/generated/entity-timelines.gen";
import { entityMetadataQueryOptions } from "~/entity/metadata";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { timelineStatIcon } from "~/entity/report-figure-icon";
import { entityTimeline } from "~/integrations/tanstack-query/generated/domains/entityTimeline.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { formatDateSpan } from "~/lib/date-span";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { parsePlainDate } from "~/lib/plain-date";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { DateRangeShortcuts } from "~/ui/data-ink/date-span-input";
import { useSectionEmpty } from "~/ui/data-ink/table/detail-section-state";
import { Visualization, visualizationState } from "~/ui/data-ink/visualization";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import {
  RecordDot,
  RecordHeading,
  RecordList,
  RecordRow,
} from "~/ui/domain/record-list";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { CalendarIcon } from "~/ui/icons/calendar.gen";
import { MoveDownIcon } from "~/ui/icons/move-down.gen";
import { MoveUpIcon } from "~/ui/icons/move-up.gen";
import { ScheduledIcon } from "~/ui/icons/scheduled.gen";
import { TimeIcon } from "~/ui/icons/time.gen";
import { Description } from "~/ui/primitives/description";
import { EnumPill } from "~/ui/primitives/enum-pill";
import { LazyTooltip } from "~/ui/primitives/tooltip";
import { Panel } from "~/ui/surfaces/panel";
import { PrevNextButtons } from "~/ui/surfaces/prev-next-buttons";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

type EntityTimelineMode = "events" | "lifecycles";

interface EntityTimelineControls {
  from?: string | undefined;
  to?: string | undefined;
  order?: EntityTimelineOrder | undefined;
  mode?: EntityTimelineMode | undefined;
}

/** The read the component performs; a test substitutes a transport-less descriptor. */
export interface EntityTimelineOperations {
  readonly timeline: typeof entityTimeline.timeline;
}

export interface EntityTimelineProps<
  E extends TimelineEntity,
> extends EntityTimelineControls {
  entity: E;
  operations?: EntityTimelineOperations | undefined;
  /** The entity's list filters; the list page passes its current filter state. */
  filters?: EntityTimelineFiltersByEntity[E] | undefined;
  /** Narrows to specific records; a detail page passes `[record.id]`. */
  ids?: readonly string[] | undefined;
  /**
   * Controlled mode: the caller owns the window/order/mode (search params on
   * a list page). Without it the controls keep local state seeded from props.
   */
  onControlsChange?: ((patch: EntityTimelineControls) => void) | undefined;
  /**
   * Where the controls draw. A list page lifts them into a 40px band under
   * its workbench band (`"band"`); a detail page keeps them in the body.
   */
  controlsPlacement?: "body" | "band" | undefined;
}

const MODE_OPTIONS: readonly (PickerOption & { value: EntityTimelineMode })[] =
  [
    {
      value: "events",
      label: "Events",
      icon: <TimeIcon className="size-4" />,
    },
    {
      value: "lifecycles",
      label: "Lifecycles",
      icon: <CalendarIcon className="size-4" />,
    },
  ];

/**
 * Kind → mark colour. Product movements keep their ledger tones; audit and
 * declared-date kinds use condition colours only where a condition exists
 * (create/delete), else the neutral mark.
 */
const KIND_COLOR = {
  acquired: "var(--positive)",
  exited: "var(--destructive)",
  discarded: "var(--warning)",
  // Money-only: nothing left the house on this row.
  adjusted: "var(--muted-foreground)",
  unknown: "var(--muted-foreground)",
  linked: "var(--muted-foreground)",
  "audit:create": "var(--positive)",
  "audit:update": "var(--muted-foreground)",
  "audit:delete": "var(--destructive)",
} as const satisfies Record<string, string>;
const KIND_LABEL = {
  acquired: "Acquired",
  exited: "Exited",
  discarded: "Discarded",
  adjusted: "Price adjusted",
  unknown: "Unknown",
  linked: "Linked purchase",
  "audit:create": "Created",
  "audit:update": "Updated",
  "audit:delete": "Deleted",
} as const satisfies Record<string, string>;

const known = <T extends Record<string, string>>(
  table: T,
  kind: string,
): string | undefined =>
  Object.hasOwn(table, kind)
    ? // SAFETY: `Object.hasOwn` proves `kind` is one of the table's own keys.
      table[kind as keyof T]
    : undefined;
const kindColor = (kind: string) =>
  known(KIND_COLOR, kind) ?? "var(--foreground)";

type KindLabel = (kind: string) => string;

/**
 * Kind → member-facing label. A `field:<key>` kind reads as the declared
 * field's label (`season.start` → "Season start"), matching the server's
 * event detail; an unknown key keeps its raw spelling.
 */
function useKindLabel(entity: TimelineEntity): KindLabel {
  // Cache-only: the list or detail page mounting the timeline has already
  // admitted this entity's metadata, and a miss only costs the friendly label.
  const bundle = useQuery({
    ...entityMetadataQueryOptions(entity),
    enabled: false,
  }).data;
  const fields: readonly { key: string; label: string }[] =
    bundle?.primary.entity === entity ? bundle.primary.fields.fields : [];
  return (kind) => {
    const table = known(KIND_LABEL, kind);
    if (table) return table;
    if (!kind.startsWith("field:")) return kind;
    const key = kind.slice("field:".length);
    const [fieldKey = key, endpoint] = key.split(".");
    const label = fields.find((field) => field.key === fieldKey)?.label;
    if (!label) return key;
    if (endpoint === undefined) return label;
    return endpoint === "start" || endpoint === "end"
      ? `${label} ${endpoint}`
      : key;
  };
}

/** A routed entity link, or plain text when the target has no browser route. */
function TimelineLink({
  link,
  className,
  title,
  children,
}: {
  link: EntityTimelineEvent["link"];
  className?: string;
  title?: string;
  children: ReactNode;
}) {
  const parsed = link ? entitySchema.safeParse(link.entity) : undefined;
  if (!link || !parsed?.success || !isShortcodeRoutedEntity(parsed.data))
    return (
      <span className={className} title={title}>
        {children}
      </span>
    );
  return (
    <EntityRouteLink
      {...entityDetailLink(parsed.data, link.id)}
      className={cn("text-primary", className)}
      title={title}
    >
      {children}
    </EntityRouteLink>
  );
}

const ORDER_OPTIONS: readonly (PickerOption & {
  value: EntityTimelineOrder;
})[] = [
  {
    value: "desc",
    label: "Newest",
    icon: <MoveDownIcon className="size-4" />,
  },
  { value: "asc", label: "Oldest", icon: <MoveUpIcon className="size-4" /> },
];

/** One labelled From / To chip of the band. */
function BandDate({
  label,
  value,
  min,
  max,
  onChange,
}: {
  label: string;
  value: string | undefined;
  min?: string | undefined;
  max?: string | undefined;
  onChange: (value: string | undefined) => void;
}) {
  const id = useId();
  return (
    <label
      htmlFor={id}
      className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground"
    >
      {label}
      <DatePickerInput
        id={id}
        value={value ?? null}
        min={min}
        max={max}
        clearable
        onChange={(next) => onChange(next ?? undefined)}
        className="w-36"
      />
    </label>
  );
}

/**
 * The list page's second band: mode seg, From / To chips, order seg and the
 * cohort line, in one 40px row under the 44px workbench band. It draws before
 * the first read resolves so the window can be set while loading.
 */
function ControlsBand({
  state,
  hasRows,
  cohort,
  onChange,
}: {
  state: ResolvedControls;
  hasRows: boolean;
  cohort: string | undefined;
  onChange: (patch: EntityTimelineControls) => void;
}) {
  const [dateRevision, setDateRevision] = useState(0);
  return (
    <div
      role="toolbar"
      aria-label="Timeline controls"
      className="flex h-10 [scrollbar-width:none] items-center gap-3 overflow-x-auto border-b border-border bg-card px-3 md:px-4 [&::-webkit-scrollbar]:hidden"
    >
      {hasRows && (
        <Picker
          mode="segmented"
          label="Timeline mode"
          options={MODE_OPTIONS}
          value={state.mode}
          iconOnlyOnPhone
          onValueChange={(value) => {
            const choice = MODE_OPTIONS.find(
              (option) => option.value === value,
            );
            if (choice) onChange({ mode: choice.value });
          }}
        />
      )}
      <DateRangeShortcuts
        onSelect={(bounds) => {
          setDateRevision((revision) => revision + 1);
          onChange({ from: bounds.dateFrom, to: bounds.dateTo });
        }}
      />
      <BandDate
        key={`from-${dateRevision}`}
        label="From"
        value={state.from}
        max={state.to}
        onChange={(from) => onChange({ from })}
      />
      <BandDate
        key={`to-${dateRevision}`}
        label="To"
        value={state.to}
        min={state.from}
        onChange={(to) => onChange({ to })}
      />
      <Picker
        mode="segmented"
        label="Timeline order"
        options={ORDER_OPTIONS}
        value={state.order}
        iconOnlyOnPhone
        onValueChange={(value) => {
          const choice = ORDER_OPTIONS.find((option) => option.value === value);
          if (choice) onChange({ order: choice.value });
        }}
      />
      {cohort && (
        <span className="ml-auto shrink-0 rounded-full bg-fill-2 px-2 py-0.5 font-mono text-2xs text-slate tabular-nums">
          {cohort}
        </span>
      )}
    </div>
  );
}

function Controls({
  from,
  to,
  order,
  mode,
  hasRows,
  onChange,
}: {
  from: string | undefined;
  to: string | undefined;
  order: EntityTimelineOrder;
  mode: EntityTimelineMode;
  hasRows: boolean;
  onChange: (patch: EntityTimelineControls) => void;
}) {
  const [dateRevision, setDateRevision] = useState(0);
  const fromId = useId();
  const toId = useId();
  return (
    <Panel
      tone="default"
      flush
      role="toolbar"
      aria-label="Timeline controls"
      className="px-3 py-2.5"
    >
      <Row align="end" justify="between" wrap gap="sm">
        <Row align="end" wrap gap="sm">
          <DateRangeShortcuts
            onSelect={(bounds) => {
              setDateRevision((revision) => revision + 1);
              onChange({ from: bounds.dateFrom, to: bounds.dateTo });
            }}
          />
          <label htmlFor={fromId} className="text-xs text-muted-foreground">
            From
            <DatePickerInput
              key={`from-${dateRevision}`}
              id={fromId}
              value={from ?? null}
              max={to}
              clearable
              onChange={(value) => onChange({ from: value ?? undefined })}
              className="mt-1 w-40"
            />
          </label>
          <label htmlFor={toId} className="text-xs text-muted-foreground">
            To
            <DatePickerInput
              key={`to-${dateRevision}`}
              id={toId}
              value={to ?? null}
              min={from}
              clearable
              onChange={(value) => onChange({ to: value ?? undefined })}
              className="mt-1 w-40"
            />
          </label>
        </Row>
        <Row align="center" wrap gap="xs">
          <Picker
            mode="segmented"
            label="Timeline order"
            options={ORDER_OPTIONS}
            value={order}
            iconOnlyOnPhone
            onValueChange={(value) => {
              const choice = ORDER_OPTIONS.find(
                (option) => option.value === value,
              );
              if (choice) onChange({ order: choice.value });
            }}
          />
          {hasRows && (
            <Picker
              mode="segmented"
              label="Timeline mode"
              options={MODE_OPTIONS}
              value={mode}
              iconOnlyOnPhone
              onValueChange={(value) => {
                const choice = MODE_OPTIONS.find(
                  (option) => option.value === value,
                );
                if (choice) onChange({ mode: choice.value });
              }}
            />
          )}
        </Row>
      </Row>
    </Panel>
  );
}

function Amount({ amount }: { amount: number | null | undefined }) {
  if (amount === undefined) return null;
  if (amount === null)
    return <Description size="xs">Amount unknown</Description>;
  if (amount < 0)
    return (
      <span className="font-mono text-xs text-positive tabular-nums">
        {formatCurrency(-amount)} recovered
      </span>
    );
  return (
    <span className="font-mono text-xs tabular-nums">
      {formatCurrency(amount)}
    </span>
  );
}

function EventLine({
  event,
  kindLabel,
}: {
  event: EntityTimelineEvent;
  kindLabel: KindLabel;
}) {
  const audit = event.kind.startsWith("audit:");
  const label = kindLabel(event.kind);
  // A declared-date event's detail is that field's label, which the kind
  // chip already says.
  const detail = event.detail === label ? null : event.detail;
  return (
    <RecordRow
      clip={!audit}
      leading={<RecordDot color={kindColor(event.kind)} label={label} />}
      primary={
        <>
          <TimelineLink
            link={event.link}
            className="min-w-0 truncate font-medium"
          >
            {event.label}
          </TimelineLink>
          <EnumPill
            icon={<TimeIcon />}
            color={kindColor(event.kind)}
            className="text-xs"
          >
            {label}
          </EnumPill>
        </>
      }
      secondary={
        detail ? (
          audit ? (
            <span className="break-words whitespace-pre-wrap">{detail}</span>
          ) : (
            <ShortcodeProse>{detail}</ShortcodeProse>
          )
        ) : null
      }
      trailing={<Amount amount={event.amount} />}
    />
  );
}

function EventGroup({
  group,
  kindLabel,
  showDate = true,
}: {
  group: EntityTimelineGroup;
  kindLabel: KindLabel;
  showDate?: boolean;
}) {
  return (
    <>
      {showDate || group.label ? (
        <RecordHeading
          label={
            <span className="flex flex-wrap items-baseline gap-2">
              {showDate ? (
                <span className="tabular-nums">
                  {group.date === null ? (
                    "Date unknown"
                  ) : (
                    <DateDisplay start={group.date} />
                  )}
                </span>
              ) : null}
              {group.label && (
                <TimelineLink link={group.link}>{group.label}</TimelineLink>
              )}
            </span>
          }
        />
      ) : null}
      {group.events.map((event) => (
        <EventLine key={event.id} event={event} kindLabel={kindLabel} />
      ))}
    </>
  );
}

function EventsView({
  groups,
  kindLabel,
}: {
  groups: EntityTimelineGroup[];
  kindLabel: KindLabel;
}) {
  if (groups.length === 0)
    return (
      <Visualization
        state={{ status: "empty" }}
        icon={ScheduledIcon}
        message="Nothing dated in this window."
      />
    );
  const dated = groups.filter((group) => group.date !== null);
  const undated = groups.filter((group) => group.date === null);
  return (
    <Stack gap="md">
      {dated.length > 0 ? (
        <Panel tone="default" flush className="px-3.5 py-2.5">
          <RecordList variant="timeline" aria-label="Timeline events">
            {dated.map((group) => (
              <EventGroup key={group.key} group={group} kindLabel={kindLabel} />
            ))}
          </RecordList>
        </Panel>
      ) : null}
      {undated.length > 0 ? (
        <section aria-label="Date unknown">
          <h3 className="mb-1.5 text-xs font-semibold text-muted-foreground">
            Date unknown
          </h3>
          <Panel tone="default" flush className="px-3.5 py-2.5">
            <RecordList variant="timeline">
              {undated.map((group) => (
                <EventGroup
                  key={group.key}
                  group={group}
                  kindLabel={kindLabel}
                  showDate={false}
                />
              ))}
            </RecordList>
          </Panel>
        </section>
      ) : null}
    </Stack>
  );
}

function LifecyclesView({
  rows,
  extent,
  kindLabel,
}: {
  rows: EntityTimelineRow[];
  extent: EntityTimelineOut["extent"];
  kindLabel: KindLabel;
}) {
  const kinds = useMemo(
    () => [...new Set(rows.flatMap((row) => row.markers.map((m) => m.kind)))],
    [rows],
  );
  if (!extent || rows.length === 0)
    return (
      <Visualization
        state={{ status: "empty" }}
        icon={ScheduledIcon}
        message="Nothing dated in this window."
      />
    );
  const start = parsePlainDate(extent.from).getTime();
  const end = parsePlainDate(extent.to).getTime();
  const span = Math.max(end - start, 86_400_000);
  const position = (date: string) =>
    Math.max(
      0,
      Math.min(100, ((parsePlainDate(date).getTime() - start) / span) * 100),
    );
  return (
    <Stack gap="sm">
      <Panel tone="default" flush className="overflow-x-auto">
        <div className="min-w-[48rem]">
          <div className="grid grid-cols-[14rem_1fr] border-b border-border bg-muted/40">
            <div className="sticky left-0 z-10 border-r border-border bg-muted p-2 font-mono text-xs">
              Record
            </div>
            <Row justify="between" className="p-2 font-mono text-xs">
              <span>{formatCalendarDay(extent.from, "dateShort")}</span>
              <span>{formatCalendarDay(extent.to, "dateShort")}</span>
            </Row>
          </div>
          {rows.map((row) => (
            <div
              key={row.id}
              className="grid grid-cols-[14rem_1fr] border-b border-border last:border-b-0"
            >
              <Row
                align="center"
                gap="sm"
                className="sticky left-0 z-10 min-w-0 border-r border-border bg-card p-2"
              >
                {row.imageUrl && (
                  <img
                    src={row.imageUrl}
                    alt=""
                    className="size-6 shrink-0 rounded-[5px] border border-border object-cover"
                  />
                )}
                <TimelineLink
                  link={row.link}
                  title={row.name}
                  className="min-w-0 truncate text-sm"
                >
                  {row.name}
                </TimelineLink>
              </Row>
              <div className="relative h-12 bg-[linear-gradient(to_right,var(--border)_1px,transparent_1px)] bg-[length:25%_100%]">
                {row.intervals.map((interval) => {
                  const clippedStart =
                    interval.start < extent.from ? extent.from : interval.start;
                  const clippedEnd =
                    !interval.end || interval.end > extent.to
                      ? extent.to
                      : interval.end;
                  if (clippedEnd < clippedStart) return null;
                  const left = position(clippedStart);
                  const right = position(clippedEnd);
                  const span = interval.end
                    ? formatDateSpan(interval.start, interval.end)
                    : interval.confident
                      ? `${formatCalendarDay(interval.start, "dateShort")} – open`
                      : `Uncertain after ${formatCalendarDay(interval.start, "dateShort")}`;
                  return (
                    <div
                      key={`${interval.start}:${interval.end ?? "open"}`}
                      title={span}
                      className={cn(
                        "absolute top-5 h-2 rounded-full",
                        interval.confident
                          ? "bg-positive/30"
                          : "border border-dashed border-muted-foreground bg-transparent",
                      )}
                      style={{
                        left: `${left}%`,
                        width: `${Math.max(right - left, 0.5)}%`,
                      }}
                    >
                      <span className="sr-only">{span}</span>
                    </div>
                  );
                })}
                {row.markers.map((marker) => (
                  <LazyTooltip
                    key={`${marker.date}:${marker.kind}:${marker.link?.entity ?? ""}:${marker.link?.id ?? ""}`}
                    content={() => (
                      <>
                        <DateDisplay start={marker.date} /> ·{" "}
                        {kindLabel(marker.kind)}
                      </>
                    )}
                  >
                    <span
                      className="absolute top-3.5 size-3 -translate-x-1/2 rounded-full border-2 border-card shadow-xs"
                      style={{
                        left: `${position(marker.date)}%`,
                        backgroundColor: kindColor(marker.kind),
                      }}
                    >
                      <span className="sr-only">
                        {formatCalendarDay(marker.date, "dateShort")} ·{" "}
                        {kindLabel(marker.kind)}
                      </span>
                    </span>
                  </LazyTooltip>
                ))}
              </div>
            </div>
          ))}
        </div>
      </Panel>
      <Row wrap gap="md" className="text-xs">
        {kinds.map((kind) => (
          <EnumPill key={kind} icon={<TimeIcon />} color={kindColor(kind)}>
            {kindLabel(kind)}
          </EnumPill>
        ))}
        <span className="inline-flex items-center gap-2">
          <span aria-hidden className="h-2 w-6 rounded-full bg-positive/30" />
          Confirmed span
        </span>
        <span className="inline-flex items-center gap-2">
          <span
            aria-hidden
            className="h-2 w-6 rounded-full border border-dashed border-muted-foreground"
          />
          Inferred
        </span>
      </Row>
    </Stack>
  );
}

/**
 * `resources.<entity>.timeline` rendered for one entity: summary tiles, the
 * declared or custom events grouped by date, and lifecycle rows when the
 * capability supplies them. A list page mounts it with its filters and the
 * `timelineFrom/To/Order/Mode` search keys; a detail page with `ids`.
 */
interface ResolvedControls {
  from: string | undefined;
  to: string | undefined;
  order: EntityTimelineOrder;
  mode: EntityTimelineMode;
}
interface TimelineControlsState {
  state: ResolvedControls;
  onChange: (patch: EntityTimelineControls) => void;
}

/** Controlled when the caller owns the controls; otherwise local state seeded from the props. */
function useTimelineControls({
  from,
  to,
  order,
  mode,
  onControlsChange,
}: {
  from: string | undefined;
  to: string | undefined;
  order: EntityTimelineOrder | undefined;
  mode: EntityTimelineMode | undefined;
  onControlsChange: EntityTimelineProps<TimelineEntity>["onControlsChange"];
}): TimelineControlsState {
  const [local, setLocal] = useState<EntityTimelineControls>({});
  if (onControlsChange)
    return {
      state: { from, to, order: order ?? "desc", mode: mode ?? "events" },
      onChange: onControlsChange,
    };
  return {
    state: {
      from: "from" in local ? local.from : from,
      to: "to" in local ? local.to : to,
      order: local.order ?? order ?? "desc",
      mode: local.mode ?? mode ?? "events",
    },
    onChange: (patch) => setLocal((previous) => ({ ...previous, ...patch })),
  };
}

/**
 * Page through the records in scope. A page change keeps the previous page on
 * screen until the next one arrives; any other control change starts over at
 * the first page.
 */
function TimelinePager({
  meta,
  onPageChange,
}: {
  meta: EntityTimelineMeta;
  onPageChange: (pageIndex: number) => void;
}) {
  const pageCount = Math.max(1, Math.ceil(meta.totalCount / meta.pageSize));
  if (pageCount === 1 && meta.pageIndex === 0) return null;
  return (
    <Row
      align="center"
      justify="end"
      gap="xs"
      className="font-mono text-2xs text-muted-foreground tabular-nums"
    >
      <span className="mr-2">
        Page {meta.pageIndex + 1} of {pageCount} ({meta.totalCount} records)
      </span>
      <PrevNextButtons
        previous={{
          label: "Go to previous page",
          onClick: () => onPageChange(meta.pageIndex - 1),
          disabled: meta.pageIndex === 0,
        }}
        next={{
          label: "Go to next page",
          onClick: () => onPageChange(meta.pageIndex + 1),
          disabled: meta.pageIndex + 1 >= pageCount,
        }}
      />
    </Row>
  );
}

function timelineParams<E extends TimelineEntity>(
  filters: EntityTimelineFiltersByEntity[E] | undefined,
  ids: readonly string[] | undefined,
  state: ResolvedControls,
  pageIndex: number,
): EntityTimelineParams<E> {
  const window: EntityTimelineWindowByEntity[E] = { order: state.order };
  if (ids && ids.length > 0) window.ids = [...ids];
  if (state.from) window.from = state.from;
  if (state.to) window.to = state.to;
  return {
    filters: filters ?? {},
    window,
    pagination: { pageIndex, pageSize: ENTITY_TIMELINE_DEFAULT_PAGE_SIZE },
  };
}

function isEmptyTimeline(data: EntityTimelineOut | undefined) {
  return (
    !!data &&
    data.meta.totalCount === 0 &&
    data.stats.length === 0 &&
    data.notes.length === 0
  );
}

export function EntityTimeline<E extends TimelineEntity>({
  entity,
  filters,
  ids,
  from,
  to,
  order,
  mode,
  onControlsChange,
  controlsPlacement = "body",
  operations = { timeline: entityTimeline.timeline },
}: EntityTimelineProps<E>) {
  const { state, onChange } = useTimelineControls({
    from,
    to,
    order,
    mode,
    onControlsChange,
  });
  // The page belongs to one scope: a new scope reads its first page.
  const scopeKey = JSON.stringify([
    entity,
    filters ?? null,
    ids ?? null,
    state.from ?? null,
    state.to ?? null,
    state.order,
  ]);
  const [page, setPage] = useState({ scopeKey, pageIndex: 0 });
  const pageIndex = page.scopeKey === scopeKey ? page.pageIndex : 0;
  const query = useQuery({
    ...entityTimelineFor(entity, operations.timeline).queryOptions(
      timelineParams(filters, ids, state, pageIndex),
    ),
  });
  const hydrated = useHydrated();
  const data = hydrated ? query.data : undefined;
  const visualization = visualizationState({
    data,
    isLoading: !hydrated || query.isLoading,
    error: hydrated ? query.error : null,
    empty: isEmptyTimeline(data),
    onRetry: () => void query.refetch(),
  });
  useSectionEmpty(isEmptyTimeline(data));
  const inBand = controlsPlacement === "band";
  const band = (hasRows: boolean, meta?: EntityTimelineMeta) =>
    inBand ? (
      <ControlsBand
        state={state}
        hasRows={hasRows}
        cohort={
          meta &&
          `${formatCount(meta.totalCount)} ${meta.totalCount === 1 ? "record" : "records"}`
        }
        onChange={onChange}
      />
    ) : null;

  const kindLabel = useKindLabel(entity);
  const hasRows = data?.rows !== undefined;
  const activeMode: EntityTimelineMode = hasRows ? state.mode : "events";
  return (
    <Stack gap="md">
      {inBand ? (
        band(hasRows, data?.meta)
      ) : (
        <Controls
          from={state.from}
          to={state.to}
          order={state.order}
          mode={activeMode}
          hasRows={hasRows}
          onChange={onChange}
        />
      )}
      <Visualization
        state={visualization}
        message="Nothing dated in this window."
      >
        {data && (
          <>
            {data.stats.length > 0 && (
              <KeyNumbers
                layout="strip"
                label="Timeline figures"
                items={data.stats.map((stat) => ({
                  id: stat.key,
                  label: stat.label,
                  icon: timelineStatIcon(stat.key),
                  value: stat.value,
                }))}
              />
            )}
            {data.notes.length > 0 && (
              <Description>
                <ShortcodeProse>{data.notes.join(" ")}</ShortcodeProse>
              </Description>
            )}
            <TimelinePager
              meta={data.meta}
              onPageChange={(next) => setPage({ scopeKey, pageIndex: next })}
            />
            {activeMode === "lifecycles" && data.rows ? (
              <>
                <LifecyclesView
                  rows={data.rows}
                  extent={data.extent}
                  kindLabel={kindLabel}
                />
                {data.groups.some((group) => group.date === null) ? (
                  <EventsView
                    groups={data.groups.filter((group) => group.date === null)}
                    kindLabel={kindLabel}
                  />
                ) : null}
              </>
            ) : (
              <EventsView groups={data.groups} kindLabel={kindLabel} />
            )}
          </>
        )}
      </Visualization>
    </Stack>
  );
}
