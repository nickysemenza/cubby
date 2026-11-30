import type { Entity } from "@cubby/schemas/entity";
import type { DetailActivityEvent } from "@cubby/schemas/entity-detail-data";
import { isAuditableEntity } from "@cubby/schemas/entity-manifest";
import { Fragment } from "react";

import { EntityAuditLink } from "~/entity/components/entity-ref-link";
import { EntityDisplayImagesProvider } from "~/entity/entity-media/entity-display-images";
import { formatInstant } from "~/lib/date-format";
import { householdLocalDate } from "~/lib/household-date";
import { formatCurrency } from "~/lib/number-format";
import { useHydrated } from "~/ui/hooks/use-hydrated";
import { VisibleContent } from "~/ui/hooks/visible-content";
import {
  RecordHeading,
  RecordList,
  RecordMore,
  RecordRow,
} from "~/ui/records/record-list";
import { DateDisplay } from "~/ui/values/date-display";

import { AuditLogList } from "../audit-log/audit-log-list";
import { useDetailActivity } from "./use-detail-data";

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
}

/**
 * One newest-first timeline: the record's own change history with the dated
 * records from the entity's declared activity relations merged in by time.
 */
export function DetailActivity({ entity, id }: { entity: Entity; id: string }) {
  // The workspace band supplies the Activity heading and `#activity` anchor.
  return (
    <VisibleContent
      fallback={
        <RecordList aria-label="Activity" state={{ status: "pending" }} />
      }
    >
      <DetailActivityContent entity={entity} id={id} />
    </VisibleContent>
  );
}

function DetailActivityContent({ entity, id }: { entity: Entity; id: string }) {
  const hydrated = useHydrated();
  const activity = useDetailActivity(
    { source: { entityKind: entity, entityId: id }, limit: 50 },
    hydrated,
  );
  const records = (
    activity.data?.pages.flatMap((page) => page.items) ?? []
  ).filter((event) => event.kind === "record");
  const more = activity.hasNextPage ? (
    <RecordList aria-label="Older records">
      <RecordMore
        label={activity.isFetchingNextPage ? "Loading…" : "Show older records"}
        onClick={() => void activity.fetchNextPage()}
      />
    </RecordList>
  ) : null;
  const images = records.flatMap((event) =>
    event.shortcode
      ? [{ entityKind: event.entity, entityId: event.shortcode }]
      : [],
  );
  if (isAuditableEntity(entity))
    return (
      <EntityDisplayImagesProvider refs={images}>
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
              at: new Date(event.date),
              node: <ActivityRecordRow event={event} />,
            })),
            pending: activity.isPending && !activity.isError,
          }}
        />
        {more}
      </EntityDisplayImagesProvider>
    );
  // An entity without a change history lists its dated records by day.
  return activity.isError || activity.isPending ? (
    <RecordList
      aria-label="Activity"
      state={
        activity.isError
          ? { status: "error", error: activity.error, title: "activity" }
          : { status: "pending" }
      }
    />
  ) : records.length === 0 ? (
    <RecordList aria-label="Activity" empty="No activity yet." />
  ) : (
    <EntityDisplayImagesProvider refs={images}>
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
