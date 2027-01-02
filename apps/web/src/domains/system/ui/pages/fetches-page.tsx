import { entitySchema } from "@cubby/schemas/entity-core";
import { shortcodeSchema } from "@cubby/schemas/identifiers";
import { SHORTCODE_TYPES } from "@cubby/schemas/values/shortcode";
import {
  type WebFetchAttempt,
  type WebFetchAttemptFilter,
  type WebFetchAttemptSummary,
  webFetchCaller,
  webFetchOutcome,
  type WebFetchProbeOut,
  type WebFetchSummary,
  webFetchTierChoice,
  type WebFetchTierChoice,
} from "@cubby/schemas/web-fetch";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { ColumnFiltersState } from "@tanstack/react-table";
import { type FormEvent, useCallback, useId, useMemo, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import RTable from "~/entity/table/table";
import { shipment } from "~/integrations/tanstack-query/generated/domains/shipment.gen";
import { webFetch } from "~/integrations/tanstack-query/generated/domains/webFetch.gen";
import { formatInstant, formatRelative } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { formatCount, formatPercent } from "~/lib/number-format";
import { MiddleTruncate } from "~/ui/data-ink/middle-truncate";
import { FilterBar } from "~/ui/data-ink/table/filter-bar";
import {
  columnFiltersToStringMap,
  type FilterBarField,
  filterStateToBarFilters,
  stringRecordToColumnFilters,
} from "~/ui/data-ink/table/filter-bar-core";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { useFilterBarDraft } from "~/ui/data-ink/table/use-filter-bar-draft";
import { useLocalTable } from "~/ui/data-ink/table/use-local-table";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { Picker } from "~/ui/forms/picker";
import { Badge, type BadgeVariant } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { showErrorToast } from "~/ui/primitives/error-details";
import { QueryError } from "~/ui/primitives/error-display";
import { Input } from "~/ui/primitives/input";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Panel } from "~/ui/surfaces/panel";
import { Section } from "~/ui/surfaces/section";
import { SidePanel } from "~/ui/surfaces/side-panel";
import { Stack } from "~/ui/surfaces/stack";
import { Toolbar } from "~/ui/surfaces/toolbar";

import { FetchTelemetry } from "./fetch-telemetry";

const OUTCOME_TONE: Record<WebFetchAttempt["outcome"], BadgeVariant> = {
  ok: "positive",
  no_match: "slate",
  auth_wall: "warning",
  bot_blocked: "destructive",
  not_found: "slate",
  timeout: "warning",
  budget_exceeded: "plum",
  error: "destructive",
};

const OUTCOME_LABEL: Record<WebFetchAttempt["outcome"], string> = {
  ok: "OK",
  no_match: "No match",
  auth_wall: "Auth wall",
  bot_blocked: "Bot blocked",
  not_found: "Not found",
  timeout: "Timeout",
  budget_exceeded: "Budget exceeded",
  error: "Error",
};

const label = (value: string) => value.replaceAll("_", " ");

function OutcomeBadge({ outcome }: { outcome: WebFetchAttempt["outcome"] }) {
  return (
    <Badge variant={OUTCOME_TONE[outcome]}>{OUTCOME_LABEL[outcome]}</Badge>
  );
}

/** The attempt's record as a canonical shortcode, or null for a legacy id. */
function attemptShortcode(entity: string, entityId: string): string | null {
  const type = SHORTCODE_TYPES.find((candidate) => candidate === entity);
  if (!type) return null;
  const parsed = shortcodeSchema(type).safeParse(entityId);
  return parsed.success ? parsed.data : null;
}

/**
 * The record a fetch served, as a pill; nothing for an unattributed fetch.
 * An attempt logged before attribution standardized on shortcodes may still
 * carry a raw UUID, which renders as muted text rather than a lookup.
 */
function AttemptEntity({
  attempt,
}: {
  attempt: Pick<WebFetchAttemptSummary, "entityType" | "entityId">;
}) {
  const entity = entitySchema.safeParse(attempt.entityType);
  if (!entity.success || !attempt.entityId)
    return <span className="text-muted-foreground">—</span>;
  const code = attemptShortcode(entity.data, attempt.entityId);
  const legacyUuid = attempt.entityId;
  if (!code)
    return (
      <MiddleTruncate
        text={legacyUuid}
        code
        title={legacyUuid}
        className="font-mono text-xs text-muted-foreground"
      />
    );
  return <EntityRefLink entity={entity.data} id={code} />;
}

const TIER_OPTIONS = webFetchTierChoice.options.map((value) => ({
  value,
  label: label(value),
}));
const ACTION_OPTIONS = [
  { value: "markdown", label: "Markdown" },
  { value: "content", label: "Rendered HTML" },
];
const CALLER_OPTIONS = webFetchCaller.options.map((value) => ({
  value,
  label: label(value),
}));
const OUTCOME_OPTIONS = webFetchOutcome.options.map((value) => ({
  value,
  label: OUTCOME_LABEL[value],
}));

const FETCH_FILTER_FIELDS: FilterBarField[] = [
  { key: "host", label: "Host", type: "text" },
  {
    key: "caller",
    label: "Caller",
    type: "select",
    options: CALLER_OPTIONS,
  },
  {
    key: "outcome",
    label: "Outcome",
    type: "select",
    options: OUTCOME_OPTIONS,
  },
];

/** Stable keys for ordered rows that may repeat: the value plus its occurrence count. */
function keyed<T>(items: readonly T[], keyOf: (item: T) => string) {
  const counts = new Map<string, number>();
  const rows: Array<{ item: T; key: string }> = [];
  for (const item of items) {
    const value = keyOf(item);
    const occurrence = (counts.get(value) ?? 0) + 1;
    counts.set(value, occurrence);
    rows.push({ item, key: `${value}:${occurrence}` });
  }
  return rows;
}

function SummaryStrip({ summary }: { summary: WebFetchSummary }) {
  const { budget } = summary;
  const okCount = summary.byOutcome.find((row) => row.key === "ok")?.count ?? 0;
  const otherSummary = summary.byOutcome
    .filter((row) => row.key !== "ok")
    .map((row) => `${formatCount(row.count)} ${label(row.key)}`)
    .join(" · ");

  return (
    <Stack gap="sm">
      <KeyNumbers
        layout="strip"
        label="Web fetch gateway summary"
        items={[
          {
            id: "browser-calls",
            label: "Browser calls today",
            value: `${formatCount(budget.calls)} / ${formatCount(budget.callLimit)}`,
            tone: budget.calls >= budget.callLimit ? "warning" : undefined,
            context: "Resets midnight UTC",
          },
          {
            id: "browser-time",
            label: "Browser time today",
            value: `${formatDuration(budget.browserMs)} / ${formatDuration(budget.browserMsLimit)}`,
            context: `${formatPercent(budget.browserMs / Math.max(1, budget.browserMsLimit))} of daily cap`,
          },
          {
            id: "cooldowns",
            label: "Host cooldowns",
            value: formatCount(summary.cooldowns.length),
            tone: summary.cooldowns.length > 0 ? "warning" : "positive",
            context: summary.cooldowns.length
              ? summary.cooldowns.map((item) => item.host).join(", ")
              : "15m pause on 429/503",
          },
          {
            id: "attempts",
            label: "Attempts kept",
            value: formatCount(summary.total),
            context: `${formatCount(okCount)} ok${otherSummary ? ` · ${otherSummary}` : ""}`,
          },
        ]}
      />
      {summary.cooldowns.length > 0 ? (
        <Panel tone="warning" className="text-xs">
          <strong>Cooling down:</strong>{" "}
          {summary.cooldowns
            .map(
              (item) =>
                `${item.host} (${item.reason}, until ${formatInstant(item.untilMs, "time")})`,
            )
            .join(" · ")}
        </Panel>
      ) : null}
    </Stack>
  );
}

/** Live probe: compact single-row toolbar to fetch a public URL through the gateway. */
function TestUrlBar({ onDone }: { onDone: (probe: WebFetchProbeOut) => void }) {
  const [url, setUrl] = useState("");
  const [tier, setTier] = useState<WebFetchTierChoice>("auto");
  const [action, setAction] = useState<"markdown" | "content">("markdown");
  const test = useMutation(
    webFetch.testUrl.mutationOptions({
      onSuccess: onDone,
      onError: (error: Error) => showErrorToast(error, "The test fetch failed"),
    }),
  );
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (url.trim()) test.mutate({ url: url.trim(), tier, action });
  };
  const urlId = useId();
  return (
    <form onSubmit={submit}>
      <Toolbar
        label="Probe public URL"
        start={
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <label
              htmlFor={urlId}
              className="shrink-0 text-xs font-medium text-muted-foreground"
            >
              Probe URL
            </label>
            <Input
              id={urlId}
              type="url"
              required
              value={url}
              placeholder="https://shop.example.test/orders/status"
              className="h-8 min-w-0 flex-1"
              onChange={(event) => setUrl(event.target.value)}
            />
          </div>
        }
        end={
          <div className="flex flex-wrap items-center gap-2">
            <Picker
              mode="choose"
              label="Tier"
              className="w-36"
              value={tier}
              options={TIER_OPTIONS}
              onValueChange={(next) =>
                setTier(webFetchTierChoice.catch("auto").parse(next))
              }
            />
            <Picker
              mode="choose"
              label="Output"
              className="w-36"
              value={action}
              options={ACTION_OPTIONS}
              onValueChange={(next) =>
                setAction(next === "content" ? "content" : "markdown")
              }
            />
            <Button type="submit" size="sm" disabled={test.isPending}>
              {test.isPending ? "Fetching…" : "Test URL"}
            </Button>
          </div>
        }
      />
    </form>
  );
}

/** One attempt in full: hops, tiers, timings, redacted preview and Replay. */
function AttemptDetail({
  id,
  onReplayed,
  onClose,
}: {
  id: string;
  onReplayed: (probe: WebFetchProbeOut) => void;
  onClose: () => void;
}) {
  const attemptQuery = useQuery(webFetch.attempt.queryOptions({ id }));
  const { data, isPending } = attemptQuery;
  const replayUrl = useMutation(
    webFetch.replay.mutationOptions({
      onSuccess: onReplayed,
      onError: (error: Error) => showErrorToast(error, "Replay failed"),
    }),
  );
  const replayLink = useMutation(
    shipment.replay_tracking_link.mutationOptions({
      onSuccess: onReplayed,
      onError: (error: Error) => showErrorToast(error, "Replay failed"),
    }),
  );
  const replaying = replayUrl.isPending || replayLink.isPending;
  const attempt = data?.attempt;
  const [mountedAt] = useState(Date.now);
  const now = useDisplayNow() ?? mountedAt;

  return (
    <SidePanel
      label="Fetch attempt"
      title={attempt?.host ?? "Fetch attempt"}
      code={attempt ? label(attempt.caller) : undefined}
      onClose={onClose}
    >
      {isPending ? (
        <LoadingLine className="p-4" />
      ) : attemptQuery.isError ? (
        <div className="p-4">
          <QueryError query={attemptQuery} title="fetch attempt" />
        </div>
      ) : !attempt ? (
        <EmptyState size="inline" className="m-4">
          This attempt has aged out of the log.
        </EmptyState>
      ) : (
        <Stack gap="md" className="p-4 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <OutcomeBadge outcome={attempt.outcome} />
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              {formatRelative(attempt.createdAt, now)} ·{" "}
              {formatDuration(attempt.durationMs)}
              {attempt.browserMsUsed !== null
                ? ` · ${formatDuration(attempt.browserMsUsed)} browser`
                : ""}
            </span>
            <AttemptEntity attempt={attempt} />
          </div>
          <dl className="grid grid-cols-[6rem_1fr] gap-x-3 gap-y-1 text-xs">
            <dt className="text-muted-foreground">Requested</dt>
            <dd className="font-mono break-all">{attempt.requestedUrl}</dd>
            <dt className="text-muted-foreground">Final</dt>
            <dd className="font-mono break-all">{attempt.finalUrl ?? "—"}</dd>
            <dt className="text-muted-foreground">Status</dt>
            <dd className="font-mono">
              {attempt.httpStatus ?? "—"} {attempt.contentType ?? ""}
            </dd>
            {attempt.title ? (
              <>
                <dt className="text-muted-foreground">Title</dt>
                <dd>{attempt.title}</dd>
              </>
            ) : null}
            {attempt.errorDetail ? (
              <>
                <dt className="text-muted-foreground">Detail</dt>
                <dd className="break-words">{attempt.errorDetail}</dd>
              </>
            ) : null}
          </dl>
          <Section id="fetch-tiers" headingAs="h3" compact title="Tiers">
            <ol className="space-y-1 text-xs">
              {keyed(attempt.tiers, (tier) => tier.tier).map(
                ({ item: tier, key }) => (
                  <li key={key}>
                    <span className="font-medium">{label(tier.tier)}</span>{" "}
                    <span className="font-mono text-muted-foreground">
                      {tier.status ?? "—"} · {formatDuration(tier.durationMs)} ·{" "}
                      {formatCount(tier.bytes)} B
                    </span>
                    {tier.rejectReason ? (
                      <span className="block text-muted-foreground">
                        {tier.rejectReason}
                      </span>
                    ) : null}
                  </li>
                ),
              )}
            </ol>
          </Section>
          <Section
            id="fetch-redirects"
            headingAs="h3"
            compact
            title="Redirects"
          >
            {attempt.redirects.length ? (
              <ol className="space-y-0.5 font-mono text-xs">
                {keyed(
                  attempt.redirects,
                  (hop) => `${hop.host}:${hop.status}`,
                ).map(({ item: hop, key }) => (
                  <li key={key}>
                    {hop.status} {hop.host}
                    {hop.setCookie ? " · set-cookie" : ""}
                  </li>
                ))}
              </ol>
            ) : (
              <p className="text-xs text-muted-foreground">
                No direct hops recorded.
              </p>
            )}
          </Section>
          {attempt.contentPreview ? (
            <Section
              id="fetch-preview"
              headingAs="h3"
              compact
              title="Redacted preview"
            >
              <pre className="max-h-72 overflow-auto rounded-md bg-well p-2 text-xs whitespace-pre-wrap">
                {attempt.contentPreview}
              </pre>
            </Section>
          ) : null}
          <div>
            <Button
              variant="outline"
              size="sm"
              disabled={!attempt.replayTarget || replaying}
              onClick={() => {
                const target = attempt.replayTarget;
                if (target?.kind === "tracking_link")
                  replayLink.mutate({ trackingLinkId: target.trackingLinkId });
                else replayUrl.mutate({ id: attempt.id });
              }}
            >
              {replaying ? "Replaying…" : "Replay"}
            </Button>
            {!attempt.replayTarget ? (
              <p className="mt-1 text-xs text-muted-foreground">
                Replay is unavailable for this attempt.
              </p>
            ) : null}
          </div>
        </Stack>
      )}
    </SidePanel>
  );
}

const attemptHelper = createCubbyColumnHelper<WebFetchAttemptSummary>();

function AttemptLogTable({
  attempts,
  openId,
  onOpen,
  onReplayed,
}: {
  attempts: readonly WebFetchAttemptSummary[];
  openId: string | null;
  onOpen: (id: string | null) => void;
  onReplayed: (probe: WebFetchProbeOut) => void;
}) {
  const [mountedAt] = useState(Date.now);
  const now = useDisplayNow() ?? mountedAt;
  const columns = useMemo(
    () =>
      createCubbyColumnCollection<WebFetchAttemptSummary>((add) => {
        add(
          attemptHelper.accessor("createdAt", {
            id: "when",
            header: "When",
            size: 110,
            sortDescFirst: true,
            meta: attachCubbyColumnMeta<WebFetchAttemptSummary>({
              entityColumnRole: "identity",
            }),
            cell: ({ row }) => (
              <span className="font-mono text-xs text-link">
                {formatRelative(row.original.createdAt, now)}
              </span>
            ),
          }),
        );
        add(
          attemptHelper.accessor("outcome", {
            id: "outcome",
            header: "Outcome",
            size: 115,
            meta: attachCubbyColumnMeta<WebFetchAttemptSummary>({
              widthKind: "state",
            }),
            cell: ({ row }) => <OutcomeBadge outcome={row.original.outcome} />,
          }),
        );
        add(
          attemptHelper.accessor("caller", {
            id: "caller",
            header: "Caller",
            size: 140,
            meta: attachCubbyColumnMeta<WebFetchAttemptSummary>({
              valueKind: "enum",
            }),
            cell: ({ row }) => label(row.original.caller),
          }),
        );
        add(
          attemptHelper.accessor("host", {
            id: "host",
            header: "Host",
            size: 200,
            meta: attachCubbyColumnMeta<WebFetchAttemptSummary>({
              prose: true,
            }),
            cell: ({ row }) => (
              <MiddleTruncate
                text={row.original.host}
                title={row.original.host}
                className="font-mono text-xs"
              />
            ),
          }),
        );
        add(
          attemptHelper.accessor(
            (row) => row.tiers.map((tier) => label(tier.tier)).join(" → "),
            {
              id: "tiers",
              header: "Tiers",
              size: 160,
              cell: ({ getValue }) => (
                <span className="text-xs text-muted-foreground">
                  {getValue() || "—"}
                </span>
              ),
            },
          ),
        );
        add(
          attemptHelper.display({
            id: "record",
            header: "Record",
            size: 140,
            cell: ({ row }) => <AttemptEntity attempt={row.original} />,
          }),
        );
        add(
          attemptHelper.accessor("durationMs", {
            id: "duration",
            header: "Time",
            size: 95,
            sortDescFirst: true,
            meta: attachCubbyColumnMeta<WebFetchAttemptSummary>({
              numeric: true,
            }),
            cell: ({ getValue }) => (
              <span className="font-mono tabular-nums">
                {formatDuration(getValue())}
              </span>
            ),
          }),
        );
      }),
    [now],
  );

  const table = useLocalTable({
    rows: attempts,
    columns,
    getRowId: (attempt) => attempt.id,
    initialSorting: [{ id: "when", desc: true }],
  });

  return (
    <RTable
      table={table}
      embedded
      ariaLabel="Web fetch attempts"
      withoutImages="Rows are outbound web fetch attempts."
      emptyState="No fetch attempts match these filters."
      currentRowId={openId ?? undefined}
      onRowClick={(row) =>
        onOpen(openId === row.original.id ? null : row.original.id)
      }
      inspector={{
        content: openId ? (
          <AttemptDetail
            id={openId}
            onReplayed={onReplayed}
            onClose={() => onOpen(null)}
          />
        ) : null,
        title: "Fetch attempt",
        onClose: () => onOpen(null),
      }}
    />
  );
}

/** Infra → Fetches: outbound page gateway summary, URL probe, and sortable attempt log. */
export function FetchesContent() {
  const [filter, setFilter] = useState<WebFetchAttemptFilter>({ limit: 100 });
  const [openId, setOpenId] = useState<string | null>(null);
  const queryFilter = useMemo<WebFetchAttemptFilter>(
    () => ({
      ...filter,
      host: filter.host?.trim() || undefined,
    }),
    [filter],
  );
  const summary = useQuery(webFetch.summary.queryOptions({}));
  const attempts = useQuery(webFetch.attempts.queryOptions(queryFilter));
  const refresh = (probe: WebFetchProbeOut) => {
    void summary.refetch();
    void attempts.refetch();
    if (probe.attempt) setOpenId(probe.attempt.id);
  };

  const externalFilters = useMemo(
    () =>
      filterStateToBarFilters(
        stringRecordToColumnFilters({
          host: filter.host,
          caller: filter.caller,
          outcome: filter.outcome,
        }),
        FETCH_FILTER_FIELDS,
      ),
    [filter.caller, filter.host, filter.outcome],
  );

  const commitFilter = useCallback((columnFilters: ColumnFiltersState) => {
    const values = columnFiltersToStringMap(columnFilters);
    setFilter({
      limit: 100,
      caller: webFetchCaller
        .optional()
        .catch(undefined)
        .parse(values.get("caller")),
      outcome: webFetchOutcome
        .optional()
        .catch(undefined)
        .parse(values.get("outcome")),
      host: values.get("host") || undefined,
    });
  }, []);

  const { draftFilters, handleChange } = useFilterBarDraft({
    externalFilters,
    fields: FETCH_FILTER_FIELDS,
    commit: commitFilter,
  });

  return (
    <Stack gap="lg">
      {summary.isError ? (
        <QueryError query={summary} title="web fetch summary" />
      ) : summary.isPending ? (
        <LoadingLine label="Loading web fetch summary…" />
      ) : null}
      {summary.data && !summary.data.available ? (
        <Panel tone="warning">
          The web-fetch egress object is not bound here, so nothing is recorded.
        </Panel>
      ) : null}
      {summary.data ? <SummaryStrip summary={summary.data} /> : null}
      {summary.data?.available ? (
        <FetchTelemetry summary={summary.data} />
      ) : null}
      <TestUrlBar onDone={refresh} />
      <Section
        id="fetch-log"
        headingAs="h2"
        title="Attempts"
        count={attempts.data?.attempts.length}
      >
        <Stack gap="sm">
          <FilterBar
            fields={FETCH_FILTER_FIELDS}
            filters={draftFilters}
            onChange={handleChange}
            searchKey="host"
            searchPlaceholder="Filter host…"
          />
          {attempts.isError ? (
            <QueryError query={attempts} title="fetch attempts" />
          ) : attempts.isPending ? (
            <LoadingLine label="Loading fetch attempts…" />
          ) : (
            <AttemptLogTable
              attempts={attempts.data.attempts}
              openId={openId}
              onOpen={setOpenId}
              onReplayed={refresh}
            />
          )}
        </Stack>
      </Section>
    </Stack>
  );
}
