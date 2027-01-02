import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { useCachedHouseholdMembers } from "~/entity/components/member-full-name";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { calendar } from "~/integrations/tanstack-query/generated/domains/calendar.gen";
import {
  rereadQueries,
  matchesTags,
} from "~/integrations/tanstack-query/operation-cache";
import { formatInstant } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { showErrorToast } from "~/ui/primitives/error-details";
import { QueryError } from "~/ui/primitives/error-display";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/ui/primitives/popover";

import {
  CalendarSwatch,
  useGoogleCalendars,
  useGrantGoogleCalendar,
} from "./google-calendar-picker";

const SYNC_AGE_MS = 5 * 60_000;

type RefreshFailure = {
  failedCount: number | null;
  failedNames: string[];
};

function summarizeRefreshFailure(
  results: readonly { sourceId: string; status: string }[],
  sources: readonly { id: string; name: string }[],
): RefreshFailure | null {
  const failed = results.filter(({ status }) => status !== "ok");
  if (failed.length === 0) return null;
  const namesById = new Map(sources.map((source) => [source.id, source.name]));
  const failedNames = failed
    .map(({ sourceId }) => namesById.get(sourceId))
    .filter((name): name is string => Boolean(name));
  return { failedCount: failed.length, failedNames };
}

function refreshFailureMessage({ failedCount, failedNames }: RefreshFailure) {
  if (failedCount === null) return "Calendars could not refresh.";
  const noun = failedCount === 1 ? "calendar" : "calendars";
  const countText = `${formatCount(failedCount)} ${noun}`;
  if (failedNames.length > 0 && failedNames.length <= 2) {
    return `${failedNames.join(" and ")} (${countText}) could not refresh.`;
  }
  return `${countText} could not refresh.`;
}

function RefreshFailureNotice({
  failure,
  onManage,
}: {
  failure: RefreshFailure;
  onManage: () => void;
}) {
  return (
    <output className="flex flex-col items-start gap-1 text-xs text-warning-ink">
      <span>{refreshFailureMessage(failure)}</span>
      <Button
        type="button"
        variant="link"
        size="xs"
        mobileSize="touch"
        className="h-auto px-0 text-xs"
        onClick={onManage}
      >
        Manage calendars…
      </Button>
    </output>
  );
}

function CalendarEventFilterFieldsets({
  options,
  sources,
  members,
}: {
  options: CalendarGoogleOptions;
  sources: readonly {
    id: string;
    name: string;
    color: string;
    memberId: string | null;
  }[];
  members: readonly { shortcode: string; label: string }[];
}) {
  const idPrefix = useId();
  const timedId = useId();
  const recurringId = useId();

  return (
    <>
      {sources.length > 0 && (
        <fieldset className="max-h-52 overflow-y-auto">
          <legend className="mb-1 text-xs font-semibold">
            Visible calendars
          </legend>
          {(options.includes || options.excludes.length > 0) && (
            <Button
              size="xs"
              variant="ghost"
              mobileSize="touch"
              onClick={options.onShowCalendars}
            >
              Show all calendars
            </Button>
          )}
          {sources.map((source) => {
            const sourceId = `${idPrefix}-${source.id}`;
            return (
              <label
                key={source.id}
                htmlFor={sourceId}
                className="flex min-h-8 cursor-pointer items-center gap-2 py-1 text-xs pointer-coarse:min-h-11"
              >
                <Checkbox
                  id={sourceId}
                  checked={
                    (!options.includes ||
                      options.includes.includes(source.id)) &&
                    !options.excludes.includes(source.id)
                  }
                  onCheckedChange={(checked) =>
                    options.onExclusionChange(source.id, !checked)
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
            );
          })}
        </fieldset>
      )}
      <fieldset className="flex flex-col gap-1 border-t pt-2 text-xs">
        <label
          htmlFor={timedId}
          className="flex cursor-pointer items-center gap-2 py-0.5 pointer-coarse:min-h-11"
        >
          <Checkbox
            id={timedId}
            checked={options.timed}
            onCheckedChange={(checked) => options.onTimedChange(checked)}
          />
          Include timed events
        </label>
        {options.onResetTimed && (
          <Button
            size="xs"
            variant="ghost"
            mobileSize="touch"
            onClick={options.onResetTimed}
          >
            Use view default
          </Button>
        )}
        <label
          htmlFor={recurringId}
          className="flex cursor-pointer items-center gap-2 py-0.5 pointer-coarse:min-h-11"
        >
          <Checkbox
            id={recurringId}
            checked={options.hideRecurring}
            onCheckedChange={(checked) => options.onRecurringChange(checked)}
          />
          Hide recurring events
        </label>
      </fieldset>
    </>
  );
}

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
  const [refreshFailure, setRefreshFailure] = useState<RefreshFailure | null>(
    null,
  );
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
            mobileSize="touch"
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
          {query.isError && <QueryError query={query} title="calendars" />}
          {query.isSuccess && !connected && (
            <Button
              size="sm"
              mobileSize="touch"
              disabled={grant.isPending}
              onClick={() => grant.mutate()}
            >
              {grant.isPending ? "Opening Google…" : "Connect Google Calendar"}
            </Button>
          )}
          {options.showEventFilters && (
            <CalendarEventFilterFieldsets
              options={options}
              sources={sources}
              members={members}
            />
          )}
          <div className="flex flex-wrap gap-1.5 border-t pt-2">
            {ownSources.length > 0 && (
              <Button
                variant="outline"
                size="sm"
                mobileSize="touch"
                disabled={refreshing}
                onClick={() => {
                  setRefreshFailure(null);
                  sync(
                    {},
                    {
                      onSuccess: ({ results }) =>
                        setRefreshFailure(
                          summarizeRefreshFailure(results, ownSources),
                        ),
                      onError: (error) => {
                        setRefreshFailure({
                          failedCount: null,
                          failedNames: [],
                        });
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
              mobileSize="touch"
              onClick={() => {
                setOpen(false);
                options.onManage();
              }}
            >
              Manage calendars…
            </Button>
          </div>
          {refreshFailure && (
            <RefreshFailureNotice
              failure={refreshFailure}
              onManage={() => {
                setOpen(false);
                options.onManage();
              }}
            />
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
