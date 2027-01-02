import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import type { PlotQueryOutput } from "@cubby/schemas/plot";
import { useQuery } from "@tanstack/react-query";

import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { QueryError } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";

import { EventBands } from "./event-insights";

export function ExploreEventStrip({
  data,
  member,
}: {
  data: PlotQueryOutput;
  member?: LedgerPartyShortcode;
}) {
  const events = useQuery(
    plot.events.queryOptions({
      dateFrom: data.dateFrom,
      dateTo: data.dateTo,
      member,
    }),
  );
  if (events.error) return <QueryError query={events} title="outings" />;
  return events.data ? (
    <EventBands data={events.data} buckets={data.buckets} />
  ) : (
    <Skeleton aria-busy="true" aria-label="Loading outings" className="h-12" />
  );
}
