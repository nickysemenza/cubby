import type { HouseholdPulse } from "@cubby/schemas/observability";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { formatInstant } from "~/lib/date-format";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { showErrorToast } from "~/ui/primitives/error-details";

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

/**
 * Advances the signed-in member's activity watermark and updates Today's
 * cached outcome digest in place so neither Today nor Work → Changes has to
 * re-read the pulse.
 */
export function useMarkActivitySeen(options?: {
  onSuccess?: (activitySeenAt: string) => void;
}) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => observability.markActivitySeen.call({}),
    onSuccess: ({ activitySeenAt }) => {
      const { queryKey } = householdPulseQueryOptions();
      queryClient.setQueryData<HouseholdPulse>(queryKey, (previous) =>
        previous?.data
          ? {
              ...previous,
              data: {
                ...previous.data,
                handledDigest: {
                  ...previous.data.handledDigest,
                  sinceAt: activitySeenAt,
                  items: previous.data.handledDigest.items.map((item) => ({
                    ...item,
                    sinceLastSeenCount: 0,
                  })),
                },
              },
            }
          : previous,
      );
      options?.onSuccess?.(activitySeenAt);
    },
    onError: (error) => showErrorToast(error, "Couldn't mark caught up"),
  });
}

/** "7:00 AM PT" from the server's quiet-hours instant, or "morning". */
export function pulseWakeTime(meta: HouseholdPulse["meta"] | undefined) {
  return meta?.quietHoursUntil
    ? `${formatInstant(meta.quietHoursUntil, "clock")} PT`
    : "morning";
}
