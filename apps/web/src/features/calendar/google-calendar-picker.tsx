import type { GoogleCalendarSourceOut } from "@cubby/schemas/calendar";
import { ledgerPartyShortcode } from "@cubby/schemas/identifiers";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

import { useCachedHouseholdMembers } from "~/entity/components/member-full-name";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import {
  authAccountsQuery,
  unwrapAuth,
} from "~/features/account/account-queries";
import { calendar } from "~/integrations/tanstack-query/generated/domains/calendar.gen";
import { authClient } from "~/lib/auth-client";
import {
  hasGmailReadonlyScope,
  hasGoogleCalendarReadonlyScope,
} from "~/lib/google-auth";
import {
  GMAIL_READONLY_SCOPE,
  GOOGLE_CALENDAR_READONLY_SCOPE,
} from "~/lib/google-auth-constants";
import { Picker } from "~/ui/forms/picker";
import { Button } from "~/ui/primitives/button";
import { showErrorToast } from "~/ui/primitives/error-details";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Switch } from "~/ui/primitives/switch";

import { calendarColor } from "./calendar-event-style";

export function CalendarSwatch({ color }: { color: string }) {
  return (
    <span
      aria-hidden
      className="inline-block size-2.5 shrink-0 rounded-full"
      style={{ backgroundColor: calendarColor(color) }}
    />
  );
}

export function useGrantGoogleCalendar(
  callbackURL: "/calendar" | "/settings#sign-in",
) {
  return useMutation({
    mutationFn: () =>
      unwrapAuth(
        authClient.linkSocial({
          provider: "google",
          callbackURL,
          scopes: [GMAIL_READONLY_SCOPE, GOOGLE_CALENDAR_READONLY_SCOPE],
        }),
      ),
    onError: (error) =>
      showErrorToast(error, "Could not open Google authorization"),
  });
}

const listOptions = calendar.listGoogleCalendars.queryOptions();
export const useGoogleCalendars = () => useQuery(listOptions);

export function GoogleCalendarPicker({
  callbackURL,
  showGrant = true,
}: {
  callbackURL: "/calendar" | "/settings#sign-in";
  showGrant?: boolean;
}) {
  const query = useGoogleCalendars();
  const accounts = useQuery(authAccountsQuery);
  const members = useCachedHouseholdMembers();
  const grant = useGrantGoogleCalendar(callbackURL);
  const queryClient = useQueryClient();
  const setSourceList = (data: NonNullable<typeof query.data>) => {
    queryClient.setQueryData(listOptions.queryKey, data);
  };
  const discover = useActionMutation({
    mutationFn: calendar.discoverGoogleCalendars.mutationOptions,
    onSuccess: setSourceList,
    error: "Could not refresh the Google calendar list",
  });
  const autoDiscovered = useRef<string | null>(null);
  const needsInitialDiscovery =
    query.data?.connections
      .filter(
        ({ canManage, calendarScopeGranted, sources }) =>
          canManage && calendarScopeGranted && sources.length === 0,
      )
      .map(({ accountId }) => accountId)
      .join(",") ?? "";
  useEffect(() => {
    if (
      !query.isSuccess ||
      !needsInitialDiscovery ||
      autoDiscovered.current === needsInitialDiscovery
    )
      return;
    autoDiscovered.current = needsInitialDiscovery;
    discover.mutate(undefined);
  }, [discover, needsInitialDiscovery, query.isSuccess]);
  const update = useActionMutation({
    mutationFn: calendar.updateGoogleCalendar.mutationOptions,
    onSuccess: setSourceList,
    error: "Could not update the calendar",
  });
  const googleAccounts =
    accounts.data?.filter(({ providerId }) => providerId === "google") ?? [];
  const gmail = googleAccounts.some(({ scopes }) =>
    hasGmailReadonlyScope(scopes),
  );
  const calendarAccess = googleAccounts.some(({ scopes }) =>
    hasGoogleCalendarReadonlyScope(scopes),
  );
  const connected =
    calendarAccess ||
    query.data?.connections.some(
      ({ canManage, calendarScopeGranted }) =>
        canManage && calendarScopeGranted,
    );
  const busy = discover.isPending || update.isPending;

  /**
   * One calendar row. `editable` is false on another member's connection:
   * only its owner changes it.
   */
  const sourceRow = (source: GoogleCalendarSourceOut, editable: boolean) => {
    const blocked = source.isCubbySubscription || Boolean(source.unavailableAt);
    return (
      <li
        key={source.id}
        className="flex min-h-10 flex-wrap items-center gap-x-2 gap-y-1 border-b border-hairline-soft py-1.5 last:border-b-0"
      >
        <CalendarSwatch color={source.color} />
        <div className="min-w-0 flex-1 text-sm">
          <p className="wrap-break-word">{source.name}</p>
          {source.isCubbySubscription && (
            <p className="text-xs text-warning-ink">Cubby subscription</p>
          )}
          {source.unavailableAt && (
            <p className="text-xs text-muted-foreground">Unavailable</p>
          )}
        </div>
        <Picker
          mode="choose"
          compact
          className="w-36 shrink-0"
          label={`Member for ${source.name}`}
          disabled={!editable || busy || blocked}
          clearable={false}
          value={source.memberId ?? "shared"}
          options={[
            { value: "shared", label: "Shared" },
            ...members.map(({ shortcode, label }) => ({
              value: shortcode,
              label,
            })),
            ...(source.memberId &&
            !members.some(({ shortcode }) => shortcode === source.memberId)
              ? [{ value: source.memberId, label: "Member" }]
              : []),
          ]}
          onValueChange={(value) => {
            const member = ledgerPartyShortcode
              .nullable()
              .safeParse(value === "shared" ? null : value);
            if (member.success)
              update.mutate({ id: source.id, memberId: member.data });
          }}
        />
        <Switch
          aria-label={`Import ${source.name}`}
          checked={source.enabled}
          disabled={!editable || busy || (blocked && !source.enabled)}
          onCheckedChange={(enabled) =>
            update.mutate({ id: source.id, enabled })
          }
        />
      </li>
    );
  };

  return (
    <div className="flex flex-col gap-2 text-sm">
      <p className="text-xs text-muted-foreground">
        Enabled calendars appear on the household calendar and are available to
        authorized MCP clients.
      </p>
      {accounts.isSuccess && (
        <p className="text-xs text-muted-foreground">
          Gmail {gmail ? "connected" : "access not granted"} · Calendar{" "}
          {connected ? "connected" : "access not granted"}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {accounts.isSuccess && query.isSuccess && !connected && showGrant && (
          <Button
            variant="outline"
            size="sm"
            disabled={grant.isPending}
            onClick={() => grant.mutate()}
          >
            {grant.isPending ? "Opening Google…" : "Grant Calendar access"}
          </Button>
        )}
        {connected && (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => discover.mutate(undefined)}
          >
            {discover.isPending
              ? "Refreshing calendar list…"
              : "Refresh calendar list"}
          </Button>
        )}
      </div>
      {query.isPending && (
        <output className="text-xs text-muted-foreground">
          Loading calendars…
        </output>
      )}
      {query.isError && (
        <ErrorDisplay
          error={query.error}
          title="Google calendars"
          onRetry={() => void query.refetch()}
        />
      )}
      {query.data?.connections
        .filter(
          (connection) =>
            connection.calendarScopeGranted || connection.sources.length > 0,
        )
        .map((connection) => (
          <div key={connection.accountId}>
            {connection.email && (
              <p className="text-xs font-medium text-muted-foreground">
                {connection.email}
              </p>
            )}
            {connection.sources.length > 0 && (
              <ul>
                {connection.sources.map((source) =>
                  sourceRow(source, connection.canManage),
                )}
              </ul>
            )}
            {connection.canManage &&
              connection.calendarScopeGranted &&
              connection.sources.length === 0 && (
                <p className="text-xs text-muted-foreground">
                  {discover.isPending
                    ? "Loading calendars…"
                    : "Refresh the calendar list to find calendars."}
                </p>
              )}
          </div>
        ))}
    </div>
  );
}
