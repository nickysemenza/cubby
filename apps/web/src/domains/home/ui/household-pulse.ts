import type { HouseholdPulse } from "@cubby/schemas/observability";
import { useQuery } from "@tanstack/react-query";

import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { formatInstant } from "~/lib/date-format";
import { useHydrated } from "~/lib/hooks/use-hydrated";

export type PulseData = NonNullable<HouseholdPulse["data"]>;

/**
 * Today's household pulse. It never polls: the route loader starts it and a
 * mark or a later visit reads it again. Quiet hours serve the retained night
 * snapshot, which can be empty (`data: null`).
 */
export const householdPulseQueryOptions = () => ({
  ...observability.householdPulse.queryOptions({}),
  refetchInterval: false as const,
  refetchOnWindowFocus: false,
});

/**
 * One read shared by every Today section. A failed read (a 503 during quiet
 * hours) or an empty night snapshot leaves each section quiet, never thrown.
 *
 * The route loader starts the read without awaiting it, so the server renders
 * before it lands while the streamed result reaches the client cache before
 * React hydrates. Until hydration finishes every section reads it as pending,
 * so the server markup and the first client render agree.
 */
export function useHouseholdPulse() {
  const { data, isPending, isError, refetch } = useQuery(
    householdPulseQueryOptions(),
  );
  return useHydrated()
    ? { data, isPending, isError, refetch }
    : { data: undefined, isPending: true, isError: false, refetch };
}

/** "7:00 AM PT" from the server's quiet-hours instant, or "morning". */
export function pulseWakeTime(meta: HouseholdPulse["meta"] | undefined) {
  return meta?.quietHoursUntil
    ? `${formatInstant(meta.quietHoursUntil, "clock")} PT`
    : "morning";
}
