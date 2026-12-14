import type { HealthGrant } from "@cubby/schemas/health";
import { type LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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

import { Reading, Trace } from "./reading";

function title(type: string) {
  return type
    .replace(
      /^HK(?:Quantity|Category|Characteristic|Clinical|Correlation|Document)?TypeIdentifier/,
      "",
    )
    .replace(/^HK/, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2");
}
const ephemeral = { gcTime: 0, staleTime: 0, retry: false } as const;
export function HealthArchive() {
  const [member, setMember] = useState<LedgerPartyShortcode>();
  const status = useQuery({
    ...health.status.queryOptions({ member }),
    ...ephemeral,
  });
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
      <ArchiveForMember key={member ?? "current"} member={member} />
    </Stack>
  );
}
function ArchiveForMember({ member }: { member?: LedgerPartyShortcode }) {
  const status = useQuery({
    ...health.status.queryOptions({ member }),
    ...ephemeral,
  });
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
  if (!status.data) return <output>Loading Health…</output>;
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
  const [client, setClient] = useState("");
  const apps = useQuery(oauth.listConnectedApps.queryOptions(null));
  const change = useMutation(
    health.grant.mutationOptions({
      onSuccess: () => {
        setClient("");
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
        {grants.map((item) => (
          <Row key={item.client} justify="between" className="flex-wrap">
            <div className="break-all">
              {item.client}
              <Description>
                {[
                  item.read ? "Read measurements" : null,
                  item.history ? "Write nutrition history" : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Description>
            </div>
            <Button
              variant="outline"
              disabled={change.isPending}
              onClick={() =>
                change.mutate({
                  client: item.client,
                  read: false,
                  history: false,
                })
              }
            >
              Revoke
            </Button>
          </Row>
        ))}
        {apps.data?.map((app) => (
          <Button
            key={app.consentId}
            variant={app.clientId === client ? "secondary" : "outline"}
            aria-pressed={app.clientId === client}
            onClick={() => setClient(app.clientId)}
          >
            {app.name ?? "Connected app"} · {app.clientId.slice(-8)}
          </Button>
        ))}
        <Input
          value={client}
          maxLength={256}
          onChange={(e) => setClient(e.target.value)}
          placeholder="OAuth client ID"
          aria-label="OAuth client ID"
        />
        <Row className="flex-wrap" gap="sm">
          <Button
            variant="outline"
            disabled={!client.trim() || change.isPending}
            onClick={() =>
              change.mutate({
                client: client.trim(),
                read: true,
                history: false,
              })
            }
          >
            Allow read-only access
          </Button>
          <Button
            variant="outline"
            disabled={!client.trim() || change.isPending}
            onClick={() =>
              change.mutate({
                client: client.trim(),
                read: false,
                history: true,
              })
            }
          >
            Allow nutrition history writes only
          </Button>
        </Row>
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
        <Description>Loading measurements…</Description>
      ) : !rows.length ? (
        <EmptyState size="inline">No samples returned.</EmptyState>
      ) : null}
      {!type.toLowerCase().includes("electrocardiogram") &&
        rows.length > 1 &&
        rows.every(
          (row) => row.unit === rows[0]?.unit && row.value !== null,
        ) && (
          <Trace
            label={
              title(type) +
              " · " +
              (rows[0]?.unit ?? "") +
              " · " +
              formatCount(rows.length) +
              " readings, oldest first"
            }
            points={rows
              .flatMap((row) =>
                row.value === null
                  ? []
                  : [{ x: Date.parse(row.start), y: row.value }],
              )
              .reverse()}
          />
        )}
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
          <SampleDetails type={type} member={member} uuid={sample.uuid} />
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
function SampleDetails({
  type,
  member,
  uuid,
}: {
  type: string;
  member?: LedgerPartyShortcode;
  uuid: string;
}) {
  const [index, setIndex] = useState(0);
  const client = useQueryClient();
  const series = useMutation({
    gcTime: 0,
    mutationFn: async (parts: number) => {
      const values: string[] = [];
      for (let part = 0; part < parts; part++) {
        const value = await client.fetchQuery({
          ...health.detail.queryOptions({ member, type, uuid, index: part }),
          ...ephemeral,
        });
        values.push(value.data);
      }
      return values.join("");
    },
  });
  const query = useQuery({
    ...health.detail.queryOptions({ member, type, uuid, index }),
    ...ephemeral,
  });
  if (query.isError)
    return <Description role="alert">Details unavailable.</Description>;
  if (!query.data) return <Description>Loading details…</Description>;
  return (
    <Stack gap="sm">
      {query.data.parts === 1 || series.data ? (
        <Reading data={series.data ?? query.data.data} />
      ) : (
        <>
          {query.data.parts <= 96 && (
            <Button
              variant="outline"
              disabled={series.isPending}
              onClick={() => series.mutate(query.data.parts)}
            >
              {series.isPending ? "Loading series…" : "View full series"}
            </Button>
          )}
          {series.isError && (
            <Description role="alert">
              Couldn’t load the full series. Try again.
            </Description>
          )}
          <pre className="max-h-72 overflow-auto text-xs break-all whitespace-pre-wrap">
            {query.data.data}
          </pre>
        </>
      )}
      {query.data.parts > 1 && !series.data && (
        <Row gap="sm">
          <Button
            variant="outline"
            disabled={!index}
            onClick={() => setIndex(index - 1)}
          >
            Previous
          </Button>
          {formatCount(index + 1)} of {formatCount(query.data.parts)}
          <Button
            variant="outline"
            disabled={index + 1 === query.data.parts}
            onClick={() => setIndex(index + 1)}
          >
            Next
          </Button>
        </Row>
      )}
    </Stack>
  );
}
