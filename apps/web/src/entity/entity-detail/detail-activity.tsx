import type { Entity } from "@cubby/schemas/entity";
import type { DetailActivityEvent } from "@cubby/schemas/entity-detail-data";
import { isAuditableEntity } from "@cubby/schemas/entity-manifest";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Fragment, useMemo } from "react";

import { EntityAuditLink } from "~/entity/components/entity-ref-link";
import {
  EntityDisplayImagesProvider,
  entityDisplayImageKey,
  type EntityDisplayImageMap,
} from "~/entity/entity-media/entity-display-images";
import { cursorQueryOptions } from "~/integrations/tanstack-query/cursor-query-options";
import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import { formatInstant } from "~/lib/date-format";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { householdDateTime, householdLocalDate } from "~/lib/household-date";
import { formatCurrency } from "~/lib/number-format";
import { DateDisplay } from "~/ui/data-ink/date-display";
import {
  RecordHeading,
  RecordList,
  RecordMore,
  RecordRow,
} from "~/ui/domain/record-list";
import { LoadingLine } from "~/ui/primitives/loading-line";

import { AuditLogList } from "../audit-log/audit-log-list";

type ActivityDate = Pick<DetailActivityEvent, "date" | "allDay">;

/**
 * A calendar-date event (`allDay`, read back as UTC midnight) or a bare
 * `YYYY-MM-DD` is a day, not an instant: `new Date()` would read it as UTC
 * midnight and shift it a day back west of UTC.
 */
const isCalendarDay = (event: ActivityDate) =>
  event.allDay || /^\d{4}-\d{2}-\d{2}$/.test(event.date);

export function activityDay(event: ActivityDate) {
  return isCalendarDay(event)
    ? event.date.slice(0, 10)
    : householdLocalDate(new Date(event.date));
}

/** The instant an event sorts at: a calendar day sits at household midnight. */
export function activityInstant(event: ActivityDate) {
  return isCalendarDay(event)
    ? householdDateTime(event.date.slice(0, 10))
    : new Date(event.date);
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

/** A dated record's row: the linked record, its context, then amount or time. */
function ActivityRecordRow({ event }: { event: DetailActivityEvent }) {
  return (
    <RecordRow
      stacked
      primary={
        event.shortcode ? (
          <EntityAuditLink
            entityKind={event.entity}
            entityId={event.shortcode}
            name={event.title}
            displayImage={event.image ?? null}
            layout="row"
          />
        ) : (
          <span className="font-medium text-foreground-strong">
            {event.title}
          </span>
        )
      }
      secondary={event.subtitle}
      trailing={
        event.amountCents !== undefined ? (
          <span className="font-mono text-foreground-strong tabular-nums">
            {formatCurrency(event.amountCents / 100)}
          </span>
        ) : isCalendarDay(event) ? undefined : (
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
}

/**
 * One newest-first timeline: the record's own change history with the dated
 * records from the entity's declared activity relations merged in by time.
 * It reads as soon as it mounts; the machinery column supplies the Activity
 * heading and `#activity` anchor.
 */
const EMPTY_IMAGE_REFS = [] as const;

export function DetailActivity({ entity, id }: { entity: Entity; id: string }) {
  const hydrated = useHydrated();
  const activity = useInfiniteQuery({
    ...cursorQueryOptions(entityGraph.detailActivity, {
      source: { entityKind: entity, entityId: id },
      limit: 50,
    }),
    enabled: hydrated,
  });
  const records = useMemo(
    () =>
      (activity.data?.pages.flatMap((page) => page.items) ?? []).filter(
        (event) => event.kind === "record",
      ),
    [activity.data],
  );
  const more = activity.hasNextPage ? (
    <RecordList aria-label="Older records">
      <RecordMore
        label={activity.isFetchingNextPage ? "Loading…" : "Show older records"}
        onClick={() => void activity.fetchNextPage()}
      />
    </RecordList>
  ) : null;
  // `entity.detailActivity` resolves cover images server-side for every record
  // event, so seed them directly (including `null` hits) instead of re-fetching.
  const seededImages = useMemo<EntityDisplayImageMap>(() => {
    const map: EntityDisplayImageMap = {};
    for (const event of records) {
      if (!event.shortcode) continue;
      map[
        entityDisplayImageKey({
          entityKind: event.entity,
          entityId: event.shortcode,
        })
      ] = event.image ?? null;
    }
    return map;
  }, [records]);
  if (isAuditableEntity(entity))
    return (
      <EntityDisplayImagesProvider
        refs={EMPTY_IMAGE_REFS}
        seeded={seededImages}
      >
        {activity.isError ? (
          <RecordList
            aria-label="Dated records"
            state={{
              status: "error",
              error: activity.error,
              title: "dated records",
            }}
          />
        ) : null}
        <AuditLogList
          record
          entityKind={entity}
          entityId={id}
          showEntityLink={false}
          extra={{
            rows: records.map((event) => ({
              id: event.id,
              at: activityInstant(event),
              node: <ActivityRecordRow event={event} />,
            })),
            pending: activity.isPending,
          }}
        />
        {more}
      </EntityDisplayImagesProvider>
    );
  // An entity without a change history lists its dated records by day.
  return activity.isError ? (
    <RecordList
      aria-label="Activity"
      state={{ status: "error", error: activity.error, title: "activity" }}
    />
  ) : activity.isPending ? (
    <LoadingLine label="Loading activity…" />
  ) : records.length === 0 ? (
    <RecordList aria-label="Activity" empty="No activity yet." />
  ) : (
    <EntityDisplayImagesProvider refs={EMPTY_IMAGE_REFS} seeded={seededImages}>
      <RecordList variant="timeline" aria-label="Activity" footer={more}>
        {groupActivityByDay(records).map(({ day, events }) => (
          <Fragment key={day}>
            <RecordHeading label={<DateDisplay start={day} />} />
            {events.map((event) => (
              <ActivityRecordRow key={event.id} event={event} />
            ))}
          </Fragment>
        ))}
      </RecordList>
    </EntityDisplayImagesProvider>
  );
}
