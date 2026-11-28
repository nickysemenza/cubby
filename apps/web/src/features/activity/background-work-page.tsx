import { entityRoster } from "@cubby/schemas/entity-roster";
import type { BackgroundWork } from "@cubby/schemas/kernel/background-work";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { Page } from "~/entity/page/page";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { useDisplayNow } from "~/ui/hooks/use-display-now";
import { Button } from "~/ui/primitives/button";

const PAGE_SIZE = 50;
const STATES = ["active", "eligible", "waiting"] as const;
const STATE_LABELS = {
  active: "Active",
  eligible: "Eligible",
  waiting: "Waiting",
};
const time = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "America/Los_Angeles",
});
const at = (value: string) => time.format(new Date(value));

function WorkItem({ item }: { item: BackgroundWork["items"][number] }) {
  return (
    <li className="grid gap-1 border-t border-border py-2 md:grid-cols-[minmax(10rem,1fr)_minmax(12rem,2fr)_minmax(8rem,1fr)] md:gap-4">
      <div className="min-w-0 font-medium">{item.label}</div>
      <div className="min-w-0">
        <p>{item.reason}</p>
        {item.state !== "active" && item.eligibleAt ? (
          <p className="text-xs text-muted-foreground">
            Eligible {at(item.eligibleAt)} Pacific
          </p>
        ) : null}
      </div>
      <div className="flex min-w-0 flex-wrap items-start gap-2">
        {item.record ? (
          <EntityRefLink
            {...item.record}
            name={`${entityRoster[item.record.entity].singular} ${item.record.id}`}
          />
        ) : null}
        {item.run ? (
          <EntityRefLink
            {...item.run}
            name={`${entityRoster[item.run.entity].singular} ${item.run.id}`}
          />
        ) : null}
        {!item.record && !item.run ? (
          <span className="text-muted-foreground">
            Targets determined during work
          </span>
        ) : null}
      </div>
    </li>
  );
}

export function BackgroundWorkPage() {
  const [offset, setOffset] = useState(0);
  const query = useQuery({
    ...machinery.backgroundWork.queryOptions({ limit: PAGE_SIZE, offset }),
    staleTime: Infinity,
    refetchInterval: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: "always",
  });
  const now = useDisplayNow();
  const data = query.data;
  const nextMinutes =
    data?.nextRelevantAt && now
      ? Math.max(0, Math.ceil((Date.parse(data.nextRelevantAt) - now) / 60_000))
      : null;
  const age =
    data && now
      ? Math.max(0, Math.floor((now - Date.parse(data.observedAt)) / 60_000))
      : 0;
  return (
    <Page
      variant="list"
      title="Background Work"
      layout="full"
      bodyGutter="standard"
    >
      <div className="flex flex-col gap-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Link to="/activity" className="text-link hover:underline">
            Work
          </Link>
          <div className="flex items-center gap-3">
            {data ? (
              <span className="text-xs text-muted-foreground">
                Observed {age === 0 ? "just now" : `${age} min ago`}
              </span>
            ) : null}
            <Button
              variant="outline"
              size="sm"
              disabled={query.isFetching}
              onClick={() => void query.refetch()}
            >
              {query.isFetching ? "Refreshing…" : "Refresh"}
            </Button>
          </div>
        </div>
        {query.isError ? (
          <ErrorDisplay
            title="background work"
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        ) : null}
        {!data && query.isPending ? (
          <output>Reading background work…</output>
        ) : null}
        {data ? (
          <>
            <section
              aria-labelledby="background-schedule"
              className="border-b border-border pb-4"
            >
              <h2 id="background-schedule" className="text-lg font-semibold">
                Schedule
              </h2>
              <ul className="mt-1 flex flex-wrap gap-x-6 gap-y-1">
                {data.schedule.windows.map((window) => (
                  <li key={window.startHour}>
                    {window.startHour % 12 || 12}{" "}
                    {window.startHour < 12 ? "a.m." : "p.m."} Pacific ·{" "}
                    {window.durationMinutes} minutes
                    {window.opens.includes("maintenance.daily")
                      ? " · Daily maintenance"
                      : ""}
                  </li>
                ))}
              </ul>
              <p className="mt-2 font-medium">
                {data.schedule.current
                  ? `Window open until ${at(data.schedule.current.end)} Pacific`
                  : `Next window ${at(data.schedule.next.start)} Pacific`}
              </p>
              {nextMinutes !== null ? (
                <p className="mt-1 text-xs text-muted-foreground">
                  Next eligibility change{" "}
                  {nextMinutes === 0 ? "now" : `in ${nextMinutes} min`}
                </p>
              ) : null}
              <p className="mt-1 text-xs text-muted-foreground">
                Manual work and time-sensitive deliveries run when needed.
                Eligibility gives the earliest opportunity to start.
              </p>
            </section>
            {data.count === 0 ? (
              <p>No background work is pending.</p>
            ) : (
              STATES.map((state) => {
                const items = data.items.filter((item) => item.state === state);
                return items.length ? (
                  <section key={state} aria-labelledby={`background-${state}`}>
                    <h2
                      id={`background-${state}`}
                      className="mb-2 text-lg font-semibold"
                    >
                      {STATE_LABELS[state]}
                    </h2>
                    <ul>
                      {items.map((item) => (
                        <WorkItem key={item.id} item={item} />
                      ))}
                    </ul>
                  </section>
                ) : null;
              })
            )}
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
              <p className="text-xs text-muted-foreground">
                {data.count
                  ? `${offset + 1}–${offset + data.items.length} of ${data.count}`
                  : "0 items"}
              </p>
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={offset === 0 || query.isFetching}
                  onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
                >
                  Previous
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={
                    offset + PAGE_SIZE >= data.count || query.isFetching
                  }
                  onClick={() => setOffset(offset + PAGE_SIZE)}
                >
                  Next
                </Button>
              </div>
            </div>
          </>
        ) : null}
      </div>
    </Page>
  );
}
