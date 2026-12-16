import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import {
  CalendarSwatch,
  useGoogleCalendars,
  useGrantGoogleCalendar,
} from "~/domains/calendar/ui/google-calendar-picker";
import { useCachedHouseholdMembers } from "~/entity/components/member-full-name";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { calendar } from "~/integrations/tanstack-query/generated/domains/calendar.gen";
import {
  rereadQueries,
  matchesTags,
} from "~/integrations/tanstack-query/operation-cache";
import { formatInstant } from "~/lib/date-format";
import { Button } from "~/ui/primitives/button";
import { showErrorToast } from "~/ui/primitives/error-details";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/ui/primitives/popover";

const SYNC_AGE_MS = 5 * 60_000;

export type CalendarGoogleOptions = {
  includes?: readonly string[];
  excludes: readonly string[];
  showEventFilters: boolean;
  eventsVisible: boolean;
  onShowCalendars: () => void;
  onResetTimed?: () => void;
  timed: boolean;
  hideRecurring: boolean;
  onExclusionChange: (id: string, excluded: boolean) => void;
  onTimedChange: (timed: boolean) => void;
  onRecurringChange: (hide: boolean) => void;
  onManage: () => void;
};

export function CalendarGoogleControls({
  options,
}: {
  options: CalendarGoogleOptions;
}) {
  const query = useGoogleCalendars();
  const members = useCachedHouseholdMembers();
  const grant = useGrantGoogleCalendar("/calendar");
  const { mutate: sync, isPending } = useMutation(
    calendar.syncGoogle.mutationOptions(),
  );
  const queryClient = useQueryClient();
  // A published full generation can change the calendar even with zero upserts.
  const { mutate: refreshStale, isPending: checking } = useMutation(
    calendar.refreshStale.mutationOptions({
      onSuccess: ({ changed }) => {
        if (changed)
          void rereadQueries(queryClient, matchesTags(ripple.calendarEvents));
      },
    }),
  );
  const [manualError, setManualError] = useState(false);
  const [open, setOpen] = useState(false);
  const mountSync = useRef(new Set<string>());
  // Grant status and syncing follow the viewer's own connections only.
  const ownConnections = useMemo(
    () => query.data?.connections.filter(({ canManage }) => canManage) ?? [],
    [query.data],
  );
  const connected = ownConnections.some(
    ({ calendarScopeGranted }) => calendarScopeGranted,
  );
  const ownSources = useMemo(
    () =>
      ownConnections
        .flatMap(({ sources }) => sources)
        .filter(({ enabled }) => enabled),
    [ownConnections],
  );
  const sources = useMemo(
    () =>
      (query.data?.connections.flatMap(({ sources }) => sources) ?? []).filter(
        ({ enabled }) => enabled,
      ),
    [query.data],
  );
  const visibleSources = useMemo(
    () =>
      sources.filter(
        (source) =>
          (!options.includes || options.includes.includes(source.id)) &&
          !options.excludes.includes(source.id),
      ),
    [sources, options.includes, options.excludes],
  );
  const lastSuccess = sources.reduce<string | undefined>((latest, source) => {
    const success = source.sync?.lastSuccessAt;
    return success && (!latest || Date.parse(success) > Date.parse(latest))
      ? success
      : latest;
  }, undefined);

  useEffect(() => {
    if (!options.eventsVisible || !connected || !query.data) return;

    const cutoff = Date.now() - SYNC_AGE_MS;
    const [first, ...rest] = ownSources
      .filter(
        (source) =>
          !mountSync.current.has(source.id) &&
          visibleSources.includes(source) &&
          !source.unavailableAt &&
          !source.sync?.syncing &&
          Date.parse(
            source.sync?.lastAttemptAt ??
              source.sync?.lastSuccessAt ??
              "1970-01-01",
          ) <= cutoff,
      )
      .map(({ id }) => id);
    if (first) {
      for (const id of [first, ...rest]) mountSync.current.add(id);
      refreshStale({ sourceIds: [first, ...rest] });
    }
  }, [
    connected,
    query.data,
    ownSources,
    refreshStale,
    options.eventsVisible,
    visibleSources,
  ]);

  const restrictions = options.showEventFilters
    ? [
        !options.eventsVisible && "Events hidden",
        !options.timed
          ? "All-day events only"
          : options.onResetTimed && "Timed included",
        options.hideRecurring && "No repeats",
        query.isSuccess && sources.length > 0 && !visibleSources.length
          ? "None visible"
          : (options.includes || options.excludes.length > 0) && "Filtered",
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
  const refreshing =
    checking || isPending || sources.some(({ sync }) => sync?.syncing);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="outline"
            size="xs"
            className="h-auto min-h-6 max-w-full whitespace-normal"
          >
            Calendars
            {restrictions && (
              <span className="min-w-0 text-start text-muted-foreground">
                {" "}
                · {restrictions}
              </span>
            )}
          </Button>
        }
      />
      <PopoverContent align="end" className="w-72">
        <div className="flex flex-col gap-2">
          {query.isPending && (
            <output className="text-xs text-muted-foreground">
              Loading calendars…
            </output>
          )}
          {query.isError && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void query.refetch()}
            >
              Retry loading calendars
            </Button>
          )}
          {query.isSuccess && !connected && (
            <Button
              size="sm"
              disabled={grant.isPending}
              onClick={() => grant.mutate()}
            >
              {grant.isPending ? "Opening Google…" : "Connect Google Calendar"}
            </Button>
          )}
          {options.showEventFilters && sources.length > 0 && (
            <fieldset className="max-h-52 overflow-y-auto">
              <legend className="mb-1 text-xs font-semibold">
                Visible calendars
              </legend>
              {(options.includes || options.excludes.length > 0) && (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={options.onShowCalendars}
                >
                  Show all calendars
                </Button>
              )}
              {sources.map((source) => (
                <label
                  key={source.id}
                  className="flex min-h-8 items-center gap-2 py-1 text-xs"
                >
                  <input
                    type="checkbox"
                    checked={
                      (!options.includes ||
                        options.includes.includes(source.id)) &&
                      !options.excludes.includes(source.id)
                    }
                    onChange={(event) =>
                      options.onExclusionChange(
                        source.id,
                        !event.target.checked,
                      )
                    }
                  />
                  <CalendarSwatch color={source.color} />
                  <span className="min-w-0 flex-1 break-words">
                    {source.name}
                  </span>
                  <span className="shrink-0 text-muted-foreground">
                    {source.memberId
                      ? (members.find(
                          ({ shortcode }) => shortcode === source.memberId,
                        )?.label ?? "Member")
                      : "Shared"}
                  </span>
                </label>
              ))}
            </fieldset>
          )}
          {options.showEventFilters && (
            <fieldset className="flex flex-col gap-2 border-t pt-2 text-xs">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={options.timed}
                  onChange={(event) =>
                    options.onTimedChange(event.target.checked)
                  }
                />
                Include timed events
              </label>
              {options.onResetTimed && (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={options.onResetTimed}
                >
                  Use view default
                </Button>
              )}
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={options.hideRecurring}
                  onChange={(event) =>
                    options.onRecurringChange(event.target.checked)
                  }
                />
                Hide recurring events
              </label>
            </fieldset>
          )}
          <div className="flex flex-wrap gap-1.5 border-t pt-2">
            {ownSources.length > 0 && (
              <Button
                variant="outline"
                size="sm"
                disabled={refreshing}
                onClick={() => {
                  setManualError(false);
                  sync(
                    {},
                    {
                      onSuccess: ({ results }) =>
                        setManualError(
                          results.some(({ status }) => status !== "ok"),
                        ),
                      onError: (error) => {
                        setManualError(true);
                        showErrorToast(error, "Calendar refresh failed");
                      },
                    },
                  );
                }}
              >
                {refreshing ? "Refreshing…" : "Refresh now"}
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setOpen(false);
                options.onManage();
              }}
            >
              Manage calendars…
            </Button>
          </div>
          {manualError && (
            <output className="text-xs text-warning-ink">
              Some calendars could not refresh.
            </output>
          )}
          {lastSuccess && (
            <p className="text-xs text-muted-foreground">
              Last synced {formatInstant(lastSuccess, "dateShortTime")}
            </p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
