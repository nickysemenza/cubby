import { type LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { health } from "~/integrations/tanstack-query/generated/domains/health.gen";
import { formatInstant, formatRelative } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { ActivityIcon } from "~/ui/icons/activity.gen";
import { CaloriesIcon } from "~/ui/icons/calories.gen";
import { WeightIcon } from "~/ui/icons/weight.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Input } from "~/ui/primitives/input";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { MeasurementChart } from "./measurement-chart";
import { displayValue, displayUnit } from "./measurement-units";

function title(type: string) {
  if (type === "HKQuantityTypeIdentifierStepCount") return "Steps";
  if (type === "HKQuantityTypeIdentifierActiveEnergyBurned")
    return "Active energy";
  if (type === "HKQuantityTypeIdentifierDistanceWalkingRunning")
    return "Walking & running distance";
  if (type === "HKQuantityTypeIdentifierBodyMass") return "Weight";
  if (type === "CubbyHealthTypeWorkoutEffortRelationship")
    return "Workout Effort Relationships";
  if (type === "HKDocumentTypeIdentifierCDA") return "Clinical Documents";
  return (
    type
      .replace(
        /^HK(?:Quantity|Category|Characteristic|Clinical|Correlation|Document)?TypeIdentifier/,
        "",
      )
      .replace(/^HK|TypeIdentifier$/g, "")
      .replace(/([a-z])([A-Z])/g, "$1 $2") ||
    type.replace(/^HK|TypeIdentifier$/g, "")
  );
}
const ephemeral = {
  gcTime: 0,
  staleTime: 0,
  retry: false,
  refetchOnReconnect: "always",
} as const;
function useHealthStatus(member?: LedgerPartyShortcode) {
  return useQuery({
    ...health.status.queryOptions({ member }),
    ...ephemeral,
    refetchInterval: (query) =>
      query.state.data?.connected
        ? !query.state.data.coverage.length ||
          query.state.data.checks.some((c) => c.state === "syncing") ||
          query.state.data.coverage.some(
            (r) => !r.complete && Date.now() - Date.parse(r.checkedAt) < 60000,
          )
          ? 8000
          : 60000
        : false,
  });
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
  const [choosing, setChoosing] = useState(false);
  const [showAll, setShowAll] = useState(false);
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
  const { checks, coverage, owner, types, connected } = status.data;
  const oldest = coverage
    .flatMap((r) => (r.earliest ? [r.earliest] : []))
    .sort()
    .at(0);
  const last = coverage
    .map((r) => r.checkedAt)
    .sort()
    .at(-1);
  const waitingForUnlock =
    connected &&
    checks.some((c) => c.state === "waitingForUnlock") &&
    !checks.some((c) => c.state === "syncing");
  const active =
    connected &&
    !waitingForUnlock &&
    (!last || Date.now() - Date.parse(last) < 90000) &&
    (checks.some((c) => c.state === "syncing") ||
      coverage.some((r) => !r.complete));
  // CDA requires a separate interactive picker. It never completes on a routine sync.
  const automatic = types.filter((t) => t !== "HKDocumentTypeIdentifierCDA");
  const checked = automatic.filter(
    (t) =>
      coverage.some((r) => r.type === t && r.complete) &&
      !checks.some(
        (c) =>
          c.type === t &&
          !["upToDate", "possiblyStale", "idle"].includes(c.state),
      ),
  ).length;
  const total = coverage.reduce((a, r) => a + r.count, 0);
  const known = new Map(coverage.map((row) => [row.type, row]));
  const all = [...new Set([...known.keys(), ...types])];
  const query = filter.trim().toLowerCase();
  const empty = new Set(all.filter((type) => !known.get(type)?.count));
  const visible = all
    .filter((type) =>
      query
        ? title(type).toLowerCase().includes(query)
        : showAll || !empty.has(type),
    )
    .sort(
      (a, b) =>
        (known.get(b)?.count ?? 0) - (known.get(a)?.count ?? 0) ||
        title(a).localeCompare(title(b)),
    );
  const current =
    (selected && all.includes(selected) ? selected : undefined) ??
    ["BodyMass", "ActiveEnergyBurned", "HeartRate", "StepCount"]
      .map((t) => "HKQuantityTypeIdentifier" + t)
      .find((t) => known.get(t)?.count) ??
    visible.find((t) => known.get(t)?.count);
  return (
    <Stack gap="lg">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-y border-border py-3 text-sm">
        <div>
          <div className="font-semibold">
            {waitingForUnlock
              ? "Sync paused · Unlock iPhone to resume"
              : active
                ? "Syncing from iPhone"
                : connected
                  ? "Apple Health connected"
                  : "No iPhone connected"}
          </div>
          <Description>
            {connected ? "Read-only" : "Disconnected"}
            {last && " · Last update " + formatRelative(last)}
          </Description>
        </div>
        <output className="flex flex-wrap gap-x-6 gap-y-2 tabular-nums">
          <span>
            <strong>{formatCount(total)}</strong> samples
          </span>
          {automatic.length > 0 && (
            <span>
              <strong>
                {checked} of {automatic.length}
              </strong>{" "}
              types checked
            </span>
          )}
          {oldest && (
            <span>
              Oldest sample{" "}
              <strong>{formatInstant(oldest, "dateShort")}</strong>
            </span>
          )}
        </output>
      </div>
      {!coverage.length && !types.length ? (
        <EmptyState size="inline">
          {owner
            ? "Connect Apple Health from the Cubby iPhone app."
            : "No measurements shared yet."}
        </EmptyState>
      ) : (
        <div className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(18rem,22rem)_minmax(0,1fr)]">
          <div className="min-w-0 space-y-2">
            {current && (
              <Button
                variant="outline"
                className="w-full justify-between lg:hidden"
                aria-expanded={choosing}
                onClick={() => setChoosing(!choosing)}
              >
                {title(current)}
                <span>{choosing ? "Close" : "Change measurement"}</span>
              </Button>
            )}
            <div
              className={
                choosing || !current ? "space-y-2" : "hidden space-y-2 lg:block"
              }
            >
              <Input
                aria-label="Find a measurement"
                placeholder="Find a measurement"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
              {!query && empty.size > 0 && (
                <Row gap="sm">
                  <Button variant="ghost" onClick={() => setShowAll(!showAll)}>
                    {showAll
                      ? "Hide empty measurements"
                      : "Show all measurements"}
                  </Button>
                  {!showAll &&
                    checks.some(
                      (check) =>
                        empty.has(check.type) &&
                        ["failed", "unavailable", "waitingForUnlock"].includes(
                          check.state,
                        ),
                    ) && (
                      <Description>
                        Some measurements couldn’t sync. Show all to review
                        them.
                      </Description>
                    )}
                </Row>
              )}
              {visible.length === 0 && (
                <EmptyState size="inline">
                  {query
                    ? "No matching measurements."
                    : "No measurements synced yet."}
                </EmptyState>
              )}
              <div className="max-h-52 divide-y divide-border overflow-y-auto lg:max-h-[65vh]">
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
                  const Icon = type.endsWith("BodyMass")
                    ? WeightIcon
                    : type.includes("Energy")
                      ? CaloriesIcon
                      : ActivityIcon;
                  return (
                    <button
                      type="button"
                      key={type}
                      aria-pressed={type === current}
                      onClick={() => {
                        setSelected(type);
                        setChoosing(false);
                      }}
                      className="flex w-full items-start gap-2 rounded-md px-2 py-2.5 text-left hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 aria-pressed:bg-accent aria-pressed:ring-1 aria-pressed:ring-primary aria-pressed:ring-inset"
                    >
                      <Icon
                        className="mt-0.5 size-4 shrink-0 text-primary"
                        aria-hidden
                      />
                      <div className="min-w-0">
                        <span className="block text-sm font-medium">
                          {title(type)}
                        </span>
                        <Description size="xs">
                          {record?.earliest && record.latest
                            ? record.earliest === record.latest
                              ? formatInstant(record.latest, "dateShort")
                              : `${formatInstant(record.earliest, "dateShort")} – ${formatInstant(record.latest, "dateShort")}`
                            : record
                              ? record.count
                                ? "Date unavailable"
                                : "No samples returned"
                              : type === "HKDocumentTypeIdentifierCDA"
                                ? "Requires document selection on iPhone"
                                : "Waiting for first sync"}
                        </Description>
                        {check?.earliestAuthorized && (
                          <Description size="xs">
                            Access from{" "}
                            {formatInstant(
                              check.earliestAuthorized,
                              "dateShort",
                            )}
                          </Description>
                        )}
                        {check &&
                          [
                            "failed",
                            "unavailable",
                            "waitingForUnlock",
                          ].includes(check.state) && (
                            <Description size="xs">
                              {check.state === "waitingForUnlock"
                                ? "Waiting for iPhone unlock"
                                : "Sync unavailable"}
                            </Description>
                          )}
                      </div>
                      {record && (
                        <div className="ml-auto shrink-0 text-right text-sm">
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
                            {stale &&
                              " · " +
                                formatRelative(checkedAt ?? record.checkedAt)}
                          </Description>
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
          {current && (
            <Measurement
              key={current}
              type={current}
              member={member}
              active={active}
            />
          )}
        </div>
      )}
    </Stack>
  );
}
function Measurement({
  member,
  type,
  active,
}: {
  member?: LedgerPartyShortcode;
  type: string;
  active: boolean;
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
    refetchInterval: active && !cursors.length ? 15000 : false,
  });
  const rows = page.data?.samples ?? [];
  const nextCursor = page.data?.nextCursor;
  return (
    <div className="min-w-0 space-y-4">
      <h2 className="sr-only text-lg font-semibold lg:not-sr-only lg:text-lg lg:font-semibold">
        {title(type)}
      </h2>
      {(type.startsWith("HKQuantityTypeIdentifier") ||
        type === "HKActivitySummaryTypeIdentifier") && (
        <MeasurementChart type={type} member={member} active={active} />
      )}
      <Section title="Recorded samples" headingAs="h3" caption="Newest first">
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
        <div className="divide-y divide-border">
          {rows.map((sample) => (
            <div className="py-2" key={sample.uuid}>
              <Disclosure
                keepFolded
                summary={formatInstant(sample.start, "dateShortTime")}
                meta={
                  sample.value === null
                    ? sample.label || sourceName(sample.source)
                    : `${formatCount(displayValue(sample.value, sample.unit), 3)} ${displayUnit(type, sample.unit)}`
                }
              >
                <Description>
                  {sourceName(sample.source)}
                  {sample.end !== sample.start &&
                    " · Ends " + formatInstant(sample.end, "dateShortTime")}
                </Description>
                {sample.label && <Description>{sample.label}</Description>}
                <Description size="xs" className="break-all">
                  {sample.source}
                </Description>
              </Disclosure>
            </div>
          ))}
        </div>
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
    </div>
  );
}

function sourceName(source: string) {
  return source.startsWith("com.apple.")
    ? "Apple Health"
    : source.includes(".")
      ? "Connected app"
      : source;
}
