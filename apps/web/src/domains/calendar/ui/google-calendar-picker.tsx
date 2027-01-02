import type { GoogleCalendarSourceOut } from "@cubby/schemas/calendar";
import {
  type LedgerPartyShortcode,
  ledgerPartyShortcode,
} from "@cubby/schemas/identifiers";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import { useEffect, useMemo, useRef, useState } from "react";

import {
  authAccountsQuery,
  unwrapAuth,
} from "~/domains/account/ui/account-queries";
import { MemberAvatar } from "~/entity/components/member-avatar";
import { useCachedHouseholdMembers } from "~/entity/components/member-full-name";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { calendar } from "~/integrations/tanstack-query/generated/domains/calendar.gen";
import { authClient } from "~/lib/auth-client";
import { formatInstant } from "~/lib/date-format";
import {
  hasGmailReadonlyScope,
  hasGoogleCalendarReadonlyScope,
} from "~/lib/google-auth";
import {
  GMAIL_READONLY_SCOPE,
  GOOGLE_CALENDAR_READONLY_SCOPE,
} from "~/lib/google-auth-constants";
import { formatCount } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Picker } from "~/ui/forms/picker";
import { PeopleIcon } from "~/ui/icons/people.gen";
import { SyncIcon } from "~/ui/icons/sync.gen";
import { Button } from "~/ui/primitives/button";
import { showErrorToast } from "~/ui/primitives/error-details";
import { QueryError } from "~/ui/primitives/error-display";
import { Input } from "~/ui/primitives/input";
import { StatusText } from "~/ui/primitives/status-text";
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
  callbackURL:
    | "/calendar"
    | "/settings/account#sign-in"
    | "/settings/purchases#purchase-email",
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

const listOptions = calendar.listEditableGoogleCalendars.queryOptions();
export const useGoogleCalendars = () => useQuery(listOptions);

type CalendarRow = {
  source: GoogleCalendarSourceOut;
  editable: boolean;
  accountEmail: string | null;
  blocked: boolean;
  /** Another connected Google account already imports this same remote calendar. */
  importedElsewhere: string | null;
};

function SyncCell({ source }: { source: GoogleCalendarSourceOut }) {
  const { sync } = source;
  if (sync?.syncing)
    return <span className="text-muted-foreground">Syncing…</span>;
  if (sync?.lastErrorCode === "auth_required")
    return (
      <StatusText tone="warning" title={sync.lastErrorMessage ?? undefined}>
        Reconnect
      </StatusText>
    );
  if (sync?.lastErrorCode)
    return (
      <StatusText tone="destructive" title={sync.lastErrorMessage ?? undefined}>
        Error
      </StatusText>
    );
  if (!source.enabled) return <span className="text-muted-foreground">—</span>;
  if (sync?.lastSuccessAt)
    return (
      <span
        className="font-mono whitespace-nowrap text-muted-foreground tabular-nums"
        title={formatInstant(sync.lastSuccessAt, "timestampExact")}
      >
        {formatInstant(sync.lastSuccessAt, "monthDayTime")}
      </span>
    );
  return <span className="text-muted-foreground">Pending</span>;
}

function canEditCalendarConnection(
  connection: { canManage: boolean; canEdit?: boolean },
  member: string | undefined,
) {
  return member
    ? (connection.canEdit ?? connection.canManage)
    : connection.canManage;
}

export function GoogleCalendarPicker({
  callbackURL,
  showGrant = true,
  compact = false,
  member,
  memberName,
}: {
  callbackURL: "/calendar" | "/settings/account#sign-in";
  showGrant?: boolean;
  /** Compact table for modal dialogs (hides Sync column and caps height). */
  compact?: boolean;
  /** Scope the list and refresh action to one household member's Google accounts. */
  member?: LedgerPartyShortcode;
  memberName?: string;
}) {
  const query = useGoogleCalendars();
  const accounts = useQuery({
    ...authAccountsQuery,
    enabled: !memberName,
  });
  const members = useCachedHouseholdMembers();
  const grant = useGrantGoogleCalendar(callbackURL);
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState("");
  const setSourceList = (data: NonNullable<typeof query.data>) => {
    queryClient.setQueryData(listOptions.queryKey, data);
  };
  const discover = useActionMutation({
    mutationFn: calendar.discoverGoogleCalendars.mutationOptions,
    onSuccess: setSourceList,
    error: "Could not refresh the Google calendar list",
  });
  const memberConnections = useMemo(() => {
    const connections = query.data?.connections ?? [];
    if (!member) return connections;
    return connections.filter(
      (connection) => connection.ledgerPartyShortcode === member,
    );
  }, [query.data, member]);
  const autoDiscovered = useRef<string | null>(null);
  const needsInitialDiscovery = memberConnections
    .filter(
      (connection) =>
        canEditCalendarConnection(connection, member) &&
        connection.calendarScopeGranted &&
        connection.sources.length === 0,
    )
    .map(({ accountId }) => accountId)
    .join(",");
  useEffect(() => {
    if (
      !query.isSuccess ||
      !needsInitialDiscovery ||
      autoDiscovered.current === needsInitialDiscovery
    )
      return;
    autoDiscovered.current = needsInitialDiscovery;
    discover.mutate(member ? { member } : undefined);
  }, [discover, member, needsInitialDiscovery, query.isSuccess]);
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
  const calendarAccess =
    !memberName &&
    googleAccounts.some(({ scopes }) => hasGoogleCalendarReadonlyScope(scopes));
  const connected =
    calendarAccess ||
    memberConnections.some(
      (connection) =>
        canEditCalendarConnection(connection, member) &&
        connection.calendarScopeGranted,
    );
  const accessReady =
    (memberName ? true : accounts.isSuccess) && query.isSuccess;
  const busy = discover.isPending || update.isPending;

  const visibleConnections = useMemo(
    () =>
      memberConnections.filter((connection) => {
        if (member) {
          return (
            connection.calendarScopeGranted || connection.sources.length > 0
          );
        }
        return (
          (connection.canManage && connection.calendarScopeGranted) ||
          connection.sources.some((source) =>
            connection.canManage ? true : source.enabled,
          )
        );
      }),
    [member, memberConnections],
  );
  const allRows = useMemo<CalendarRow[]>(() => {
    // Compute duplicate-import hints across all household connections so split
    // member columns still warn when the same calendar is enabled elsewhere.
    const enabledByRemoteId = new Map<
      string,
      Array<{ accountId: string; label: string }>
    >();
    for (const connection of query.data?.connections ?? []) {
      for (const source of connection.sources) {
        // Birthdays calendars share one Google ID across accounts but hold
        // each person's own contacts, so they are distinct calendars.
        if (!source.enabled || source.kind === "birthdays") continue;
        const list = enabledByRemoteId.get(source.remoteCalendarId) ?? [];
        list.push({
          accountId: connection.accountId,
          label: connection.email ?? "another account",
        });
        enabledByRemoteId.set(source.remoteCalendarId, list);
      }
    }
    return visibleConnections.flatMap((connection) => {
      const editable = canEditCalendarConnection(connection, member);
      const visibleSources = member
        ? connection.sources
        : connection.canManage
          ? connection.sources
          : connection.sources.filter((source) => source.enabled);
      return visibleSources.map((source) => {
        const other =
          source.kind === "birthdays"
            ? undefined
            : enabledByRemoteId
                .get(source.remoteCalendarId)
                ?.find((entry) => entry.accountId !== connection.accountId);
        return {
          source,
          editable,
          accountEmail: connection.email,
          blocked: source.isCubbySubscription || Boolean(source.unavailableAt),
          importedElsewhere: other?.label ?? null,
        };
      });
    });
  }, [member, query.data, visibleConnections]);
  const normalizedFilter = filter.trim().toLowerCase();
  const rows = useMemo(
    () =>
      normalizedFilter
        ? allRows.filter(
            ({ source, accountEmail }) =>
              source.name.toLowerCase().includes(normalizedFilter) ||
              (accountEmail?.toLowerCase().includes(normalizedFilter) ?? false),
          )
        : allRows,
    [allRows, normalizedFilter],
  );
  const enabledCount = useMemo(
    () => allRows.filter(({ source }) => source.enabled).length,
    [allRows],
  );
  const memberOptions = useMemo(
    () => [
      {
        value: "shared",
        label: "Shared",
        icon: <PeopleIcon className="size-3.5 text-muted-foreground" />,
      },
      ...members.map(({ shortcode, label, fullName, image }) => ({
        value: shortcode,
        label,
        icon: (
          <MemberAvatar
            ledgerPartyId={shortcode}
            name={fullName}
            image={image}
            size="default"
          />
        ),
      })),
    ],
    [members],
  );
  const memberByShortcode = useMemo(
    () => new Map(members.map((member) => [member.shortcode, member])),
    [members],
  );
  const singleAccountEmail =
    visibleConnections.length === 1 ? visibleConnections[0]?.email : null;
  const multipleAccounts = visibleConnections.length > 1;

  return (
    <div className="flex flex-col gap-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          Enabled calendars appear on the household calendar and are available
          to authorized MCP clients.
        </p>
        <div className="flex items-center gap-2">
          {accessReady && !connected && showGrant && (
            <Button
              variant="outline"
              size="xs"
              disabled={grant.isPending}
              onClick={() => grant.mutate()}
            >
              {grant.isPending ? "Opening Google…" : "Grant Calendar access"}
            </Button>
          )}
          {connected && (
            <Button
              variant="outline"
              size="xs"
              disabled={busy}
              onClick={() => discover.mutate(member ? { member } : undefined)}
            >
              <SyncIcon
                aria-hidden
                className={cn(
                  "size-3",
                  discover.isPending &&
                    "animate-spin motion-reduce:animate-none",
                )}
              />
              {discover.isPending ? "Refreshing…" : "Refresh list"}
            </Button>
          )}
        </div>
      </div>

      {showGrant && accessReady && !connected && !memberName && (
        <p className="text-xs text-muted-foreground">
          Gmail {gmail ? "connected" : "access not granted"} · Calendar access
          not granted.
        </p>
      )}

      {!showGrant && accessReady && !connected && (
        <p className="text-xs text-muted-foreground">
          {memberName
            ? `Sign in as ${memberName} to grant Google Calendar access.`
            : "Grant Calendar access above to choose which Google calendars to import."}
        </p>
      )}

      {query.isPending && (
        <output className="text-xs text-muted-foreground">
          Loading calendars…
        </output>
      )}

      {query.isError && <QueryError query={query} title="Google calendars" />}

      {query.isSuccess && connected && allRows.length === 0 && (
        <p className="text-xs text-muted-foreground">
          {discover.isPending
            ? "Loading calendars from Google…"
            : "No calendars found yet. Click Refresh list to load calendars from Google."}
        </p>
      )}

      {allRows.length > 0 && (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="font-mono tabular-nums">
              {formatCount(enabledCount)} of {formatCount(allRows.length)}{" "}
              enabled
              {singleAccountEmail ? (
                <span className="font-sans"> · {singleAccountEmail}</span>
              ) : null}
            </span>
            {(allRows.length >= 8 || filter !== "") && (
              <Input
                type="search"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                placeholder="Filter calendars…"
                aria-label="Filter Google calendars"
                className="h-7 w-48 text-xs max-md:h-auto max-md:min-h-11 max-md:w-full"
              />
            )}
          </div>
          <StaticTable
            rows={rows}
            rowKey={({ source }) => source.id}
            aria-label="Google calendars"
            containerClassName={cn(
              "rounded-well border border-hairline-soft bg-card",
              compact && "max-h-72 overflow-y-auto",
            )}
            rowClassName={({ blocked }) => (blocked ? "opacity-60" : undefined)}
            emptyMessage="No calendars match that filter."
            columns={(col) => [
              {
                id: "calendar",
                header: "Calendar",
                rowHeader: true,
                cell: ({ source, importedElsewhere }) => (
                  <div className="flex min-w-0 items-center gap-2">
                    <CalendarSwatch color={source.color} />
                    <span
                      className="min-w-0 truncate font-medium text-foreground"
                      title={source.name}
                    >
                      {source.name}
                    </span>
                    {source.primary && (
                      <span className="shrink-0 rounded-chip bg-muted px-2 py-0.5 text-2xs font-normal text-muted-foreground">
                        Primary
                      </span>
                    )}
                    {importedElsewhere && (
                      <span
                        className={cn(
                          "shrink-0 text-2xs font-normal",
                          source.enabled
                            ? "text-warning-ink"
                            : "rounded-chip bg-muted px-1.5 py-0.5 text-muted-foreground",
                        )}
                        title={
                          source.enabled
                            ? `Also imported from ${importedElsewhere} — events are deduplicated, so only one needs to be enabled.`
                            : `Already imported from ${importedElsewhere}`
                        }
                      >
                        {source.enabled
                          ? "Duplicate import"
                          : "Already imported"}
                      </span>
                    )}
                    {source.isCubbySubscription && (
                      <span className="shrink-0 text-2xs font-normal text-warning-ink">
                        Cubby feed
                      </span>
                    )}
                    {source.unavailableAt && (
                      <span className="shrink-0 text-2xs font-normal text-muted-foreground">
                        Unavailable
                      </span>
                    )}
                  </div>
                ),
              },
              col.text("Account", ({ accountEmail }) => accountEmail ?? "—", {
                hidden: !multipleAccounts,
                width: "180px",
                truncate: true,
                cellClassName: "text-muted-foreground",
              }),
              {
                id: "member",
                header: "Member",
                width: "160px",
                cell: ({ source, editable, blocked }) => {
                  const assigned = source.memberId
                    ? memberByShortcode.get(source.memberId)
                    : undefined;
                  if (editable && !blocked) {
                    return (
                      <Picker
                        mode="choose"
                        compact
                        label={`Member for ${source.name}`}
                        disabled={busy}
                        clearable={false}
                        value={source.memberId ?? "shared"}
                        options={[
                          ...memberOptions,
                          ...(source.memberId && !assigned
                            ? [
                                {
                                  value: source.memberId,
                                  label: "Member",
                                  icon: (
                                    <MemberAvatar
                                      ledgerPartyId={source.memberId}
                                      name="Member"
                                      size="default"
                                    />
                                  ),
                                },
                              ]
                            : []),
                        ]}
                        onValueChange={(value) => {
                          const member = ledgerPartyShortcode
                            .nullable()
                            .safeParse(value === "shared" ? null : value);
                          if (member.success)
                            update.mutate({
                              id: source.id,
                              memberId: member.data,
                            });
                        }}
                      />
                    );
                  }
                  return (
                    <span className="flex items-center gap-1.5 text-muted-foreground">
                      {source.memberId ? (
                        <MemberAvatar
                          ledgerPartyId={source.memberId}
                          name={assigned?.fullName ?? "Member"}
                          image={assigned?.image}
                          size="compact"
                        />
                      ) : (
                        <PeopleIcon aria-hidden className="size-3.5 shrink-0" />
                      )}
                      <span className="truncate">
                        {source.memberId
                          ? (assigned?.label ?? "Member")
                          : "Shared"}
                      </span>
                    </span>
                  );
                },
              },
              col.text("Sync", ({ source }) => <SyncCell source={source} />, {
                hidden: compact,
                width: "152px",
              }),
              {
                id: "import",
                header: "Import",
                width: "68px",
                headClassName: "text-right",
                cellClassName: "text-right",
                cell: ({ source, editable, blocked }) => (
                  <div className="flex justify-end">
                    <Switch
                      aria-label={`Import ${source.name}`}
                      checked={source.enabled}
                      disabled={
                        !editable || busy || (blocked && !source.enabled)
                      }
                      onCheckedChange={(enabled) =>
                        update.mutate({ id: source.id, enabled })
                      }
                    />
                  </div>
                ),
              },
            ]}
          />
        </div>
      )}
    </div>
  );
}
