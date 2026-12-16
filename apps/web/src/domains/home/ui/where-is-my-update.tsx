import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCompactRelative, formatInstant } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { type Fact, Facts } from "~/ui/domain/facts";
import { Disclosure } from "~/ui/surfaces/disclosure";

import { HomeCard } from "./home-list";
import { useHouseholdPulse } from "./household-pulse";

/**
 * "Where is my update?": the latest photo import's handoff and when the
 * calendar was last published to CalDAV. Publication is all Cubby knows;
 * when a device fetches it is the device's business.
 */
export function WhereIsMyUpdate() {
  const pulse = useHouseholdPulse();
  const now = useDisplayNow();
  const update = pulse.data?.data?.whereIsMyUpdate;
  if (!update) return null;
  const { photoRun, calendarFeed } = update;
  const facts: Fact[] = [
    {
      label: "Photos",
      value: photoRun ? (
        <span className="inline-flex flex-wrap items-center gap-x-1.5">
          <EntityRefLink
            entity="run"
            id={photoRun.shortcode}
            name={photoRun.label}
            bare
          />
          <span>{photoRun.stateSummary}</span>
          <span className="text-muted-foreground">
            · next: {photoRun.nextActor} ·{" "}
            <time
              dateTime={photoRun.updatedAt}
              title={formatInstant(photoRun.updatedAt, "timestampExact")}
              className="font-mono tabular-nums"
            >
              {now === undefined
                ? formatInstant(photoRun.updatedAt, "monthDayTime")
                : formatCompactRelative(photoRun.updatedAt, now)}
            </time>
          </span>
        </span>
      ) : (
        "No photo import yet"
      ),
    },
    {
      label: "Calendar",
      value: (
        <span
          title={
            calendarFeed.publishedAt
              ? formatInstant(calendarFeed.publishedAt, "timestampExact")
              : undefined
          }
        >
          {calendarFeed.statusLabel}
        </span>
      ),
    },
  ];
  return (
    <HomeCard>
      <Disclosure summary="Where is my update?">
        <Facts layout="list" facts={facts} />
      </Disclosure>
    </HomeCard>
  );
}
