import type { HealthGrant } from "@cubby/schemas/health";
import { type LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { health } from "~/integrations/tanstack-query/generated/domains/health.gen";
import { oauth } from "~/integrations/tanstack-query/generated/domains/oauth.gen";
import { formatInstant, formatRelative } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Input } from "~/ui/primitives/input";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

function title(type: string) {
  return type
    .replace(
      /^HK(?:Quantity|Category|Characteristic|Clinical|Correlation|Document)?TypeIdentifier/,
      "",
    )
    .replace(/^HK/, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2");
}
const ephemeral = {
  gcTime: 0,
  staleTime: 0,
  retry: false,
  refetchOnReconnect: "always",
} as const;
function useHealthStatus(member?: LedgerPartyShortcode) {
  return useQuery({ ...health.status.queryOptions({ member }), ...ephemeral });
}
export function HealthArchive() {
  const [member, setMember] = useState<LedgerPartyShortcode>();
  const status = useHealthStatus(member);
  return (
    <Stack gap="md">
      <Row gap="sm" className="flex-wrap">
        {status.data?.members.map((item) => (
          <Button
            key={item.id}
            variant={item.id === status.data.member ? "secondary" : "ghost"}
            aria-pressed={item.id === status.data.member}
            onClick={() => setMember(item.id)}
          >
            {item.name}
          </Button>
        ))}
      </Row>
      <ArchiveForMember
        key={member ?? "current"}
        member={member}
        status={status}
      />
    </Stack>
  );
}
function ArchiveForMember({
  member,
  status,
}: {
  member?: LedgerPartyShortcode;
  status: ReturnType<typeof useHealthStatus>;
}) {
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<string>();
  if (status.isError)
    return (
      <Row gap="sm">
        <Description role="alert">
          Unable to load Health. Check your member login.
        </Description>
        <Button variant="outline" onClick={() => void status.refetch()}>
          Retry
        </Button>
      </Row>
    );
  if (!status.data)
    return (
      <output>
        {status.isPaused ? "Health unavailable offline." : "Loading Health…"}
      </output>
    );
  const { checks, coverage, owner, types, grants, connected } = status.data;
  if (selected)
    return (
      <Stack gap="md">
        <Row>
          <Button variant="ghost" onClick={() => setSelected(undefined)}>
            All measurements
          </Button>
        </Row>
        <Measurement key={selected} type={selected} member={member} />
      </Stack>
    );
  const known = new Map(coverage.map((row) => [row.type, row]));
  const visible = [...new Set([...known.keys(), ...types])]
    .filter((type) =>
      title(type).toLowerCase().includes(filter.trim().toLowerCase()),
    )
    .sort(
      (a, b) =>
        (known.get(b)?.count ?? 0) - (known.get(a)?.count ?? 0) ||
        title(a).localeCompare(title(b)),
    );
  return (
    <Stack gap="lg">
      <Section
        title="Apple Health"
        headingAs="h2"
        caption={
          connected
            ? "Read-only sync from iPhone"
            : coverage.length
              ? "Disconnected · Saved history remains available."
              : "No iPhone connected"
        }
      >
        {!coverage.length && !types.length ? (
          <EmptyState size="inline">
            {owner
              ? "Connect Apple Health from Nutrition in the Cubby iPhone app."
              : "No measurements shared yet."}
          </EmptyState>
        ) : (
          <Stack gap="md">
            <Input
              aria-label="Find a measurement"
              placeholder="Find a measurement"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
            {visible.length === 0 && (
              <EmptyState size="inline">No matching measurements.</EmptyState>
            )}
            <div className="divide-y divide-border">
              {visible.map((type) => {
                const record = known.get(type);
                const check = checks.find((check) => check.type === type);
                const checkedAt =
                  record &&
                  check?.checkedAt &&
                  Date.parse(check.checkedAt) > Date.parse(record.checkedAt)
                    ? check.checkedAt
                    : record?.checkedAt;
                const stale =
                  checkedAt && Date.now() - Date.parse(checkedAt) > 86400000;
                return (
                  <Row key={type} justify="between" gap="md" className="py-3">
                    <div className="min-w-0">
                      <Button
                        variant="link"
                        className="h-auto max-w-full px-0 text-left whitespace-normal"
                        onClick={() => setSelected(type)}
                      >
                        {title(type)}
                      </Button>
                      <Description size="xs">
                        {record?.earliest && record.latest
                          ? `${formatInstant(record.earliest, "dateShort")} – ${formatInstant(record.latest, "dateShort")}`
                          : record
                            ? "No samples returned"
                            : "Waiting for first sync"}
                      </Description>
                      {check?.earliestAuthorized && (
                        <Description size="xs">
                          Access from{" "}
                          {formatInstant(check.earliestAuthorized, "dateShort")}
                        </Description>
                      )}
                      {check &&
                        ["failed", "unavailable", "waitingForUnlock"].includes(
                          check.state,
                        ) && (
                          <Description size="xs">
                            {check.state === "waitingForUnlock"
                              ? "Waiting for iPhone unlock"
                              : "Sync unavailable"}
                          </Description>
                        )}
                    </div>
                    {record && (
                      <div className="text-right">
                        <span className="font-mono tabular-nums">
                          {formatCount(record.count)}
                        </span>
                        <Description
                          size="xs"
                          className={stale ? "text-warning-ink" : undefined}
                        >
                          {!connected
                            ? "Saved"
                            : !types.includes(type)
                              ? "Sync off"
                              : !record.complete
                                ? "Backfill incomplete"
                                : stale
                                  ? "Possibly stale"
                                  : "Checked"}{" "}
                          · {formatRelative(checkedAt ?? record.checkedAt)}
                        </Description>
                      </div>
                    )}
                  </Row>
                );
              })}
            </div>
          </Stack>
        )}
      </Section>
      {owner && (
        <ClientAccess grants={grants} refresh={() => void status.refetch()} />
      )}
    </Stack>
  );
}

function ClientAccess({
  grants,
  refresh,
}: {
  grants: HealthGrant[];
  refresh: () => void;
}) {
  const apps = useQuery(oauth.listConnectedApps.queryOptions(null));
  const change = useMutation(
    health.grant.mutationOptions({
      onSuccess: () => {
        refresh();
      },
    }),
  );
  return (
    <Disclosure summary="Health client access" keepFolded>
      <Stack gap="md">
        <Description>
          Only authorize a client that provides a health or fitness service. The
          client may send your records to its AI provider. Household sharing
          alone gives clients no access.
        </Description>
        {apps.isLoading && <output>Loading connected apps…</output>}
        {apps.isError && (
          <Description role="alert">Unable to load connected apps.</Description>
        )}
        {apps.data?.length === 0 && (
          <Description>No connected apps.</Description>
        )}
        {apps.data?.map((app) => {
          const client = app.clientId;
          const current = grants.find((g) => g.client === client) ?? {
            client,
            read: false,
            history: false,
          };
          return (
            <fieldset key={app.consentId} disabled={change.isPending}>
              <legend className="font-medium">
                {app.name ?? "Connected app"} · {client.slice(-8)}
              </legend>
              <Stack gap="sm">
                <label className="flex min-h-11 items-center gap-2">
                  <input
                    type="checkbox"
                    checked={current.read}
                    onChange={(event) =>
                      change.mutate({ ...current, read: event.target.checked })
                    }
                  />{" "}
                  Read my Health archive
                </label>
                <label className="flex min-h-11 items-center gap-2">
                  <input
                    type="checkbox"
                    checked={current.history}
                    onChange={(event) =>
                      change.mutate({
                        ...current,
                        history: event.target.checked,
                      })
                    }
                  />{" "}
                  Write my nutrition history
                </label>
              </Stack>
            </fieldset>
          );
        })}
        {change.isError && (
          <Description role="alert">
            Unable to save permission. Try again.
          </Description>
        )}
      </Stack>
    </Disclosure>
  );
}
function Measurement({
  member,
  type,
}: {
  member?: LedgerPartyShortcode;
  type: string;
}) {
  const [cursors, setCursors] = useState<string[]>([]);
  const page = useQuery({
    ...health.browse.queryOptions({
      member,
      type,
      cursor: cursors.at(-1),
      limit: 50,
    }),
    ...ephemeral,
  });
  const rows = page.data?.samples ?? [];
  const nextCursor = page.data?.nextCursor;
  return (
    <Section
      title={title(type)}
      headingAs="h2"
      caption="Newest first · Original sources"
    >
      {page.isError ? (
        <Description role="alert">
          Couldn’t load these measurements.
        </Description>
      ) : page.isPending ? (
        <Description>
          {page.isPaused
            ? "Measurements unavailable offline."
            : "Loading measurements…"}
        </Description>
      ) : !rows.length ? (
        <EmptyState size="inline">No samples returned.</EmptyState>
      ) : null}
      {rows.map((sample) => (
        <Disclosure
          key={sample.uuid}
          keepFolded
          summary={formatInstant(sample.start, "dateShortTime")}
          meta={
            sample.value === null
              ? sample.source
              : `${formatCount(sample.value, 4)} ${sample.unit ?? ""}`
          }
        >
          <Description>
            {sample.source} · Ends {formatInstant(sample.end, "dateShortTime")}
          </Description>
          {sample.label && <Description>{sample.label}</Description>}
        </Disclosure>
      ))}
      <Row gap="md">
        {cursors.length > 0 && (
          <Button
            variant="outline"
            onClick={() => setCursors(cursors.slice(0, -1))}
          >
            Newer
          </Button>
        )}
        {nextCursor && (
          <Button
            variant="outline"
            onClick={() => setCursors([...cursors, nextCursor])}
          >
            Older
          </Button>
        )}
      </Row>
    </Section>
  );
}
