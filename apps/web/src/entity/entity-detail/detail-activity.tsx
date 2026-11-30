import type { Entity } from "@cubby/schemas/entity";
import type { DetailActivityEvent } from "@cubby/schemas/entity-detail-data";
import type { AuditableEntity } from "@cubby/schemas/entity-manifest";
import { isAuditableEntity } from "@cubby/schemas/entity-manifest";
import { useState } from "react";

import { EntityAuditLink } from "~/entity/components/entity-ref-link";
import { EntityDisplayImagesProvider } from "~/entity/entity-media/entity-display-images";
import { useEntityMetadata } from "~/entity/metadata";
import { formatCalendarDay, formatInstant } from "~/lib/date-format";
import { dateSpanParts } from "~/lib/date-span";
import { householdLocalDate } from "~/lib/household-date";
import { formatCurrency } from "~/lib/number-format";
import { useHouseholdToday } from "~/lib/use-household-today";
import { QuerySection } from "~/ui/feedback/query-section";
import { useHydrated } from "~/ui/hooks/use-hydrated";
import { VisibleContent } from "~/ui/hooks/visible-content";
import {
  RecordDot,
  RecordList,
  RecordMore,
  RecordRow,
} from "~/ui/records/record-list";

import {
  type ActivityFilter,
  ActivityFilterChips,
  isActivityFiltered,
  matchesActivityFilter,
  useActivityFilter,
} from "../audit-log/activity-filter";
import { AuditLogList } from "../audit-log/audit-log-list";
import { useDetailActivity } from "./use-detail-data";

const changeVerb = (action: string) =>
  action === "create"
    ? "Created"
    : action === "update"
      ? "Updated"
      : action === "delete"
        ? "Deleted"
        : action;

function activityDay(event: DetailActivityEvent) {
  return event.allDay
    ? event.date.slice(0, 10)
    : householdLocalDate(new Date(event.date));
}

function groupActivityByDay(events: readonly DetailActivityEvent[]) {
  const groups: { day: string; events: DetailActivityEvent[] }[] = [];
  for (const event of events) {
    const day = activityDay(event);
    const last = groups.at(-1);
    if (last?.day === day) last.events.push(event);
    else groups.push({ day, events: [event] });
  }
  return groups;
}

/** Each change can name an entity outside the route's direct dependencies. */
function ChangeSubtitle({ event }: { event: DetailActivityEvent }) {
  const fields: readonly { key: string; label: string }[] = useEntityMetadata(
    event.entity,
  ).fields.fields;
  return event.subtitle
    ?.split(", ")
    .map((key) => fields.find((field) => field.key === key)?.label ?? key)
    .join(", ");
}

/**
 * One newest-first timeline: dated records from the entity's declared
 * activity relations merged with the record's own change history.
 */
export function DetailActivity({ entity, id }: { entity: Entity; id: string }) {
  // The workspace section supplies the Activity heading and `#history` anchor.
  return (
    <VisibleContent
      fallback={
        <RecordList
          aria-label="Recent changes and spend"
          state={{ status: "pending" }}
        />
      }
    >
      <DetailActivityContent entity={entity} id={id} />
    </VisibleContent>
  );
}

function DetailActivityContent({ entity, id }: { entity: Entity; id: string }) {
  const hydrated = useHydrated();
  const activity = useDetailActivity(
    { source: { entityKind: entity, entityId: id }, limit: 8 },
    hydrated,
  );
  const loaded = activity.data?.pages.flatMap((page) => page.items) ?? [];
  const [filter, setFilter] = useActivityFilter();
  // The chips describe writes, so any pressed one leaves only matching changes.
  const events = isActivityFiltered(filter)
    ? loaded.filter(
        (event) =>
          event.channel !== undefined &&
          matchesActivityFilter(filter, {
            action: event.title,
            channel: event.channel,
          }),
      )
    : loaded;
  const groups = groupActivityByDay(events);
  const today = useHouseholdToday() ?? householdLocalDate();
  return (
    <>
      {activity.isError || activity.isPending ? (
        <RecordList
          aria-label="Recent changes and spend"
          state={
            activity.isError
              ? { status: "error", error: activity.error, title: "activity" }
              : { status: "pending" }
          }
        />
      ) : loaded.length === 0 ? (
        <RecordList
          aria-label="Recent changes and spend"
          empty="No activity yet."
        />
      ) : (
        <EntityDisplayImagesProvider
          refs={events.flatMap((event) =>
            event.kind === "record" && event.shortcode
              ? [{ entityKind: event.entity, entityId: event.shortcode }]
              : [],
          )}
        >
          {isAuditableEntity(entity) ? (
            <div className="mb-2">
              <ActivityFilterChips filter={filter} onChange={setFilter} />
            </div>
          ) : null}
          <div
            // The Activity column is narrow: there each day leads its entries
            // as a line, and the date gutter returns from 26rem.
            className="@container/activity space-y-1.5"
            aria-label="Recent changes and spend"
          >
            {events.length === 0 ? (
              <p className="text-xs/5 text-muted-foreground">
                No loaded changes match.
              </p>
            ) : null}
            {groups.map(({ day, events: dayEvents }) => (
              <div
                key={day}
                className="grid grid-cols-1 items-start @min-[26rem]/activity:grid-cols-[6.5rem_minmax(0,1fr)]"
              >
                <div className="flex flex-wrap items-baseline gap-x-1.5 pt-0.5">
                  <time
                    dateTime={day}
                    className="text-xs/4 font-medium text-foreground-strong tabular-nums"
                  >
                    {formatCalendarDay(
                      day,
                      day.startsWith(today.slice(0, 4))
                        ? "monthDay"
                        : "dateShort",
                    )}
                  </time>
                  <div className="text-xs/4 text-muted-foreground">
                    {dateSpanParts(day, null, today).relative}
                  </div>
                </div>
                <RecordList
                  variant="timeline"
                  aria-label={`${formatCalendarDay(day, "dateShort")} activity`}
                >
                  {dayEvents.map((event) => {
                    const title =
                      event.kind === "change"
                        ? changeVerb(event.title)
                        : event.title;
                    const subtitle = event.subtitle;
                    const primary =
                      event.kind === "record" && event.shortcode ? (
                        <EntityAuditLink
                          entityKind={event.entity}
                          entityId={event.shortcode}
                          name={title}
                          displayImage={event.image ?? null}
                          layout="row"
                        />
                      ) : (
                        <span className="font-medium text-foreground-strong">
                          {title}
                        </span>
                      );
                    return (
                      <RecordRow
                        key={event.id}
                        stacked
                        leading={
                          event.kind === "change" ? (
                            <RecordDot
                              label={title}
                              color={
                                event.title === "update"
                                  ? "var(--action-change)"
                                  : undefined
                              }
                              spoken={false}
                              tone={
                                event.title === "create"
                                  ? "positive"
                                  : event.title === "delete"
                                    ? "destructive"
                                    : undefined
                              }
                            />
                          ) : undefined
                        }
                        primary={
                          <>
                            {primary}
                            {event.kind === "change" && subtitle ? (
                              <span className="text-xs text-muted-foreground">
                                <QuerySection
                                  title="activity fields"
                                  resetKey={event.entity}
                                  fallback={subtitle}
                                >
                                  <ChangeSubtitle event={event} />
                                </QuerySection>
                              </span>
                            ) : null}
                          </>
                        }
                        secondary={
                          event.kind === "record" ? subtitle : undefined
                        }
                        trailing={
                          event.amountCents !== undefined ? (
                            <span className="font-mono text-foreground-strong tabular-nums">
                              {formatCurrency(event.amountCents / 100)}
                            </span>
                          ) : event.allDay ? undefined : (
                            <time
                              dateTime={event.date}
                              className="font-mono text-xs text-muted-foreground tabular-nums"
                            >
                              {formatInstant(event.date, "clock")}
                            </time>
                          )
                        }
                      />
                    );
                  })}
                </RecordList>
              </div>
            ))}
            {activity.hasNextPage ? (
              <div className="grid grid-cols-1 @min-[26rem]/activity:grid-cols-[6.5rem_minmax(0,1fr)]">
                <span aria-hidden />
                <RecordList aria-label="Older activity">
                  <RecordMore
                    label={
                      activity.isFetchingNextPage ? "Loading…" : "Show older"
                    }
                    onClick={() => void activity.fetchNextPage()}
                  />
                </RecordList>
              </div>
            ) : null}
          </div>
        </EntityDisplayImagesProvider>
      )}
      {isAuditableEntity(entity) ? (
        <ChangeDetails entity={entity} id={id} filter={filter} />
      ) : null}
    </>
  );
}

/** The full audit trail behind the summarized change rows: previous and
 * applied values, actor, and Run provenance. Queried only once opened. */
function ChangeDetails({
  entity,
  id,
  filter,
}: {
  entity: AuditableEntity;
  id: string;
  filter: ActivityFilter;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="mt-1 text-sm"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="w-fit cursor-pointer rounded-sm text-xs text-muted-foreground outline-none hover:text-foreground-strong focus-visible:ring-2 focus-visible:ring-ring">
        Change details
      </summary>
      {open ? (
        <div className="mt-2">
          <AuditLogList
            entityKind={entity}
            entityId={id}
            filter={filter}
            showEntityLink={false}
          />
        </div>
      ) : null}
    </details>
  );
}
