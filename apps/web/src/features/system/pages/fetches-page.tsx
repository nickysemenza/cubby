import { entitySchema } from "@cubby/schemas/entity-core";
import { shortcodeSchema } from "@cubby/schemas/identifiers";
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
import { SHORTCODE_TYPES } from "@cubby/shared";
import { useMutation, useQuery } from "@tanstack/react-query";
import { type FormEvent, useId, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { Page } from "~/entity/page/page";
import { shipment } from "~/integrations/tanstack-query/generated/domains/shipment.gen";
import { webFetch } from "~/integrations/tanstack-query/generated/domains/webFetch.gen";
import { formatRelative } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { Picker } from "~/ui/forms/picker";
import { Badge, type BadgeVariant } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { showErrorToast } from "~/ui/primitives/error-details";
import { Input } from "~/ui/primitives/input";
import { countedProgress, ProgressMeter } from "~/ui/primitives/progress-meter";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";
import { NestedSheet } from "~/ui/surfaces/nested-sheet";
import { Panel } from "~/ui/surfaces/panel";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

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

const label = (value: string) => value.replaceAll("_", " ");

function OutcomeBadge({ outcome }: { outcome: WebFetchAttempt["outcome"] }) {
  return <Badge variant={OUTCOME_TONE[outcome]}>{label(outcome)}</Badge>;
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
  // Not a shortcode, so no pill: the legacy private id as plain muted text.
  const legacyUuid = attempt.entityId;
  if (!code)
    return (
      <span
        className="block max-w-36 truncate font-mono text-xs text-muted-foreground"
        title={legacyUuid}
      >
        {legacyUuid}
      </span>
    );
  return <EntityRefLink entity={entity.data} id={code} />;
}

const ALL = "all";
const TIER_OPTIONS = webFetchTierChoice.options.map((value) => ({
  value,
  label: label(value),
}));
const ACTION_OPTIONS = [
  { value: "markdown", label: "markdown" },
  { value: "content", label: "rendered HTML" },
];
const CALLER_OPTIONS = [
  { value: ALL, label: "All callers" },
  ...webFetchCaller.options.map((value) => ({ value, label: label(value) })),
];
const OUTCOME_OPTIONS = [
  { value: ALL, label: "All outcomes" },
  ...webFetchOutcome.options.map((value) => ({ value, label: label(value) })),
];

/** Stable keys for rows that may repeat: the value, then its repeat count. */
function keyed<T>(items: readonly T[], keyOf: (item: T) => string) {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const base = keyOf(item);
    const repeat = seen.get(base) ?? 0;
    seen.set(base, repeat + 1);
    return { item, key: repeat ? `${base}#${repeat}` : base };
  });
}

/** Today's Browser Run budget, cooldowns and counts by outcome, caller, host. */
function SummaryPanels({ summary }: { summary: WebFetchSummary }) {
  const { budget } = summary;
  const now = Date.now();
  return (
    <div className="grid gap-3 md:grid-cols-3">
      <Panel tone="default" title="Browser Run today" headingAs="h3">
        <Stack gap="sm">
          <ProgressMeter
            value={countedProgress({
              done: Math.min(budget.calls, budget.callLimit),
              total: budget.callLimit,
              unit: "calls",
            })}
          />
          <ProgressMeter
            value={countedProgress({
              done: Math.min(
                Math.round(budget.browserMs / 1000),
                Math.round(budget.browserMsLimit / 1000),
              ),
              total: Math.round(budget.browserMsLimit / 1000),
              unit: "browser seconds",
            })}
          />
          <p className="text-xs text-muted-foreground">
            Automated callers stop at either cap; a test or replay ignores it.
            Resets at midnight UTC ({budget.day}).
          </p>
        </Stack>
      </Panel>
      <Panel tone="default" title="Host cooldowns" headingAs="h3">
        {summary.cooldowns.length ? (
          <ul className="space-y-1 text-sm">
            {summary.cooldowns.map((cooldown) => (
              <li key={cooldown.host} className="flex justify-between gap-2">
                <span className="truncate font-mono">{cooldown.host}</span>
                <span className="shrink-0 text-muted-foreground">
                  {cooldown.reason}, ends{" "}
                  {formatRelative(
                    new Date(cooldown.untilMs).toISOString(),
                    now,
                  )}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">
            No host is cooling down. A 429 or 503 pauses a host for 15 minutes.
          </p>
        )}
      </Panel>
      <Panel
        tone="default"
        title={`${formatCount(summary.total)} attempts kept`}
        headingAs="h3"
      >
        <Stack gap="sm">
          <div className="flex flex-wrap gap-1.5">
            {summary.byOutcome.map((row) => (
              <span key={row.key} className="flex items-center gap-1 text-sm">
                <OutcomeBadge
                  outcome={webFetchOutcome.catch("error").parse(row.key)}
                />
                {formatCount(row.count)}
              </span>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">
            {summary.byCaller
              .map((row) => `${label(row.key)} ${formatCount(row.count)}`)
              .join(" · ") || "No callers yet."}
          </p>
          <p className="text-xs text-muted-foreground">
            Busiest hosts:{" "}
            {summary.byHost
              .slice(0, 5)
              .map((row) => `${row.key} (${formatCount(row.count)})`)
              .join(", ") || "none"}
          </p>
        </Stack>
      </Panel>
    </div>
  );
}

/** Live probe: fetch a public URL through the gateway, outside the budget. */
function TestUrlPanel({
  onDone,
}: {
  onDone: (probe: WebFetchProbeOut) => void;
}) {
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
    <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
      <div className="flex min-w-64 flex-1 flex-col gap-1 text-xs text-muted-foreground">
        <label htmlFor={urlId}>Public URL</label>
        <Input
          id={urlId}
          type="url"
          required
          value={url}
          placeholder="https://shop.example.test/orders/status"
          onChange={(event) => setUrl(event.target.value)}
        />
      </div>
      <Picker
        mode="choose"
        label="Tier"
        value={tier}
        options={TIER_OPTIONS}
        onValueChange={(next) =>
          setTier(webFetchTierChoice.catch("auto").parse(next))
        }
      />
      <Picker
        mode="choose"
        label="Browser action"
        value={action}
        options={ACTION_OPTIONS}
        onValueChange={(next) =>
          setAction(next === "content" ? "content" : "markdown")
        }
      />
      <Button type="submit" disabled={test.isPending}>
        {test.isPending ? "Fetching…" : "Test URL"}
      </Button>
    </form>
  );
}

/** One attempt in full: hops, tiers, timings, redacted preview and Replay. */
function AttemptDetail({
  id,
  onReplayed,
}: {
  id: string;
  onReplayed: (probe: WebFetchProbeOut) => void;
}) {
  const { data, isPending } = useQuery(webFetch.attempt.queryOptions({ id }));
  const replayUrl = useMutation(
    webFetch.replay.mutationOptions({
      onSuccess: onReplayed,
      onError: (error: Error) => showErrorToast(error, "Replay failed"),
    }),
  );
  // A tracking link is re-read from its row and polled by the shipment domain.
  const replayLink = useMutation(
    shipment.replay_tracking_link.mutationOptions({
      onSuccess: onReplayed,
      onError: (error: Error) => showErrorToast(error, "Replay failed"),
    }),
  );
  const replaying = replayUrl.isPending || replayLink.isPending;
  const attempt = data?.attempt;
  if (isPending) return <p className="p-4 text-sm">Loading…</p>;
  if (!attempt)
    return (
      <EmptyState size="inline" className="m-4">
        This attempt has aged out of the log.
      </EmptyState>
    );
  return (
    <Stack gap="md" className="p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <OutcomeBadge outcome={attempt.outcome} />
        <span className="font-medium">{label(attempt.caller)}</span>
        <span className="text-muted-foreground">
          {formatRelative(attempt.createdAt, Date.now())} ·{" "}
          {formatCount(attempt.durationMs)} ms
          {attempt.browserMsUsed !== null
            ? ` · ${formatCount(attempt.browserMsUsed)} browser ms`
            : ""}
        </span>
        <AttemptEntity attempt={attempt} />
      </div>
      <dl className="grid grid-cols-[8rem_1fr] gap-x-3 gap-y-1">
        <dt className="text-muted-foreground">Requested</dt>
        <dd className="font-mono break-all">{attempt.requestedUrl}</dd>
        <dt className="text-muted-foreground">Final</dt>
        <dd className="font-mono break-all">{attempt.finalUrl ?? "—"}</dd>
        <dt className="text-muted-foreground">Status</dt>
        <dd>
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
      <Section id="fetch-tiers" headingAs="h3" title="Tiers">
        <ol className="space-y-1">
          {keyed(attempt.tiers, (tier) => tier.tier).map(
            ({ item: tier, key }) => (
              <li key={key}>
                <span className="font-medium">{label(tier.tier)}</span>{" "}
                <span className="text-muted-foreground">
                  {tier.status ?? "no status"} · {formatCount(tier.bytes)} bytes
                  · {formatCount(tier.durationMs)} ms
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
      <Section id="fetch-hops" headingAs="h3" title="Redirect hops">
        {attempt.redirects.length ? (
          <ol className="space-y-0.5 font-mono text-xs">
            {keyed(attempt.redirects, (hop) => `${hop.host}:${hop.status}`).map(
              ({ item: hop, key }) => (
                <li key={key}>
                  {hop.status} {hop.host}
                  {hop.setCookie ? " · set-cookie" : ""}
                </li>
              ),
            )}
          </ol>
        ) : (
          <p className="text-muted-foreground">No direct hops recorded.</p>
        )}
      </Section>
      {attempt.contentPreview ? (
        <Section id="fetch-preview" headingAs="h3" title="Redacted preview">
          <pre className="max-h-96 overflow-auto rounded-md bg-well p-2 text-xs whitespace-pre-wrap">
            {attempt.contentPreview}
          </pre>
        </Section>
      ) : null}
      <div>
        <Button
          variant="outline"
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
            Its URL carried a token and no tracking link names it, so it cannot
            be replayed.
          </p>
        ) : null}
      </div>
    </Stack>
  );
}

function AttemptLog({
  attempts,
  onOpen,
}: {
  attempts: WebFetchAttemptSummary[];
  onOpen: (id: string) => void;
}) {
  const now = Date.now();
  if (!attempts.length)
    return (
      <EmptyState size="inline">
        No fetch attempts match these filters.
      </EmptyState>
    );
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>When</TableHead>
          <TableHead>Outcome</TableHead>
          <TableHead>Caller</TableHead>
          <TableHead>Host</TableHead>
          <TableHead>Tiers</TableHead>
          <TableHead>Record</TableHead>
          <TableHead className="text-right">Time</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {attempts.map((attempt) => (
          <TableRow key={attempt.id}>
            <TableCell>
              <Button
                variant="link"
                size="sm"
                onClick={() => onOpen(attempt.id)}
              >
                {formatRelative(attempt.createdAt, now)}
              </Button>
            </TableCell>
            <TableCell>
              <OutcomeBadge outcome={attempt.outcome} />
            </TableCell>
            <TableCell>{label(attempt.caller)}</TableCell>
            <TableCell className="max-w-48 truncate font-mono text-xs">
              {attempt.host}
            </TableCell>
            <TableCell className="text-xs text-muted-foreground">
              {attempt.tiers.map((tier) => label(tier.tier)).join(" → ") || "—"}
            </TableCell>
            <TableCell className="max-w-44 overflow-hidden">
              <AttemptEntity attempt={attempt} />
            </TableCell>
            <TableCell className="text-right tabular-nums">
              {formatCount(attempt.durationMs)} ms
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/** System → Fetches: the observable face of Cubby's outbound page gateway. */
export function FetchesPage() {
  const [filter, setFilter] = useState<WebFetchAttemptFilter>({ limit: 100 });
  const [hostDraft, setHostDraft] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const hostId = useId();
  const summary = useQuery(webFetch.summary.queryOptions({}));
  const attempts = useQuery(webFetch.attempts.queryOptions(filter));
  const refresh = (probe: WebFetchProbeOut) => {
    void summary.refetch();
    void attempts.refetch();
    if (probe.attempt) setOpenId(probe.attempt.id);
  };
  return (
    <Page variant="list" listChrome="workbench" title="Fetches">
      <Stack gap="lg">
        {summary.data && !summary.data.available ? (
          <Panel tone="warning">
            The web-fetch egress object is not bound here, so nothing is
            recorded.
          </Panel>
        ) : null}
        {summary.data ? <SummaryPanels summary={summary.data} /> : null}
        <Section id="fetch-test" headingAs="h2" title="Test URL">
          <TestUrlPanel onDone={refresh} />
        </Section>
        <Section id="fetch-log" headingAs="h2" title="Attempts">
          <Stack gap="sm">
            <form
              className="flex flex-wrap items-end gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                setFilter((previous) => ({
                  ...previous,
                  host: hostDraft.trim() || undefined,
                }));
              }}
            >
              <Picker
                mode="choose"
                label="Caller"
                value={filter.caller ?? ALL}
                options={CALLER_OPTIONS}
                onValueChange={(next) =>
                  setFilter((previous) => ({
                    ...previous,
                    caller: webFetchCaller
                      .optional()
                      .catch(undefined)
                      .parse(next === ALL ? undefined : next),
                  }))
                }
              />
              <Picker
                mode="choose"
                label="Outcome"
                value={filter.outcome ?? ALL}
                options={OUTCOME_OPTIONS}
                onValueChange={(next) =>
                  setFilter((previous) => ({
                    ...previous,
                    outcome: webFetchOutcome
                      .optional()
                      .catch(undefined)
                      .parse(next === ALL ? undefined : next),
                  }))
                }
              />
              <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                <label htmlFor={hostId}>Host</label>
                <Input
                  id={hostId}
                  value={hostDraft}
                  placeholder="track.example.test"
                  onChange={(event) => setHostDraft(event.target.value)}
                />
              </div>
              <Button type="submit" variant="outline">
                Filter
              </Button>
            </form>
            {attempts.data ? (
              <AttemptLog
                attempts={attempts.data.attempts}
                onOpen={setOpenId}
              />
            ) : (
              <p className="text-sm text-muted-foreground">Loading attempts…</p>
            )}
          </Stack>
        </Section>
      </Stack>
      <NestedSheet
        open={openId !== null}
        title="Fetch attempt"
        onClose={() => setOpenId(null)}
      >
        {openId ? <AttemptDetail id={openId} onReplayed={refresh} /> : null}
      </NestedSheet>
    </Page>
  );
}
