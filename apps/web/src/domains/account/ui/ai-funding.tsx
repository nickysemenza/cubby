import { CHATGPT_USAGE_URL } from "@cubby/schemas/chatgpt";
import type {
  AiFundingStatus,
  FundingAvailability,
  FundingRefusalSource,
} from "@cubby/schemas/mail-import-settings";
import {
  AI_FUNDING_SOURCES,
  CREDIT_SOURCE_IDS,
  FUNDING_SOURCE_IDS,
  type FundingSourceId,
} from "@cubby/schemas/values/ai/funding";
import { mapRecord } from "@cubby/schemas/values/record";
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import pluralize from "pluralize";
import { Fragment, useState, type ReactNode } from "react";

import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { aiFunding } from "~/integrations/tanstack-query/generated/domains/aiFunding.gen";
import { formatInstant } from "~/lib/date-format";
import { formatCurrency } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { ErrorIcon } from "~/ui/icons/error.gen";
import { PendingIcon } from "~/ui/icons/pending.gen";
import { SuccessIcon } from "~/ui/icons/success.gen";
import { Button } from "~/ui/primitives/button";
import {
  CodeBlock,
  CodeBlockContent,
  CodeBlockHeader,
} from "~/ui/primitives/code-block";
import { Description } from "~/ui/primitives/description";
import { EnumPill } from "~/ui/primitives/enum-pill";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

const clock = (iso: string) => formatInstant(iso, "clock");

/** "2 Runs and 14 work items waiting for funding" */
const waitingText = ({ runs, work }: AiFundingStatus["waiting"]) =>
  [
    runs ? pluralize("Run", runs, true) : null,
    work ? pluralize("work item", work, true) : null,
  ]
    .filter(Boolean)
    .join(" and ") + " waiting for funding";
const when = (iso: string) => formatInstant(iso, "monthDayTime");

type SourceId = FundingSourceId;
type Blocker = NonNullable<FundingAvailability["blocker"]>;

const SOURCES = FUNDING_SOURCE_IDS.map((id) => ({
  id,
  source: AI_FUNDING_SOURCES[id].label,
}));

/** Who recovers it: amber resets by itself, red waits for a member. */
const TONE = {
  positive: { color: "var(--positive)", Icon: SuccessIcon },
  warning: { color: "var(--warning)", Icon: PendingIcon },
  destructive: { color: "var(--destructive)", Icon: ErrorIcon },
} as const;

type Verdict = { tone: keyof typeof TONE; label: string };

/** The server's availability verdict in a few words, shared by every summary. */
function fundingVerdict(budget: AiFundingStatus, id: SourceId): Verdict {
  const { availability } = budget[id];
  const { until } = availability;
  const blocker: Blocker | null = availability.blocker;
  switch (blocker) {
    case null:
      return { tone: "positive", label: "Usable" };
    case "provider_refused":
      return {
        tone: "destructive",
        label: until ? `Refused until ${when(until)}` : "Refused by provider",
      };
    case "plan_limit":
      return until
        ? { tone: "warning", label: `Usage limit · resets ${when(until)}` }
        : { tone: "destructive", label: "Usage limit · reset time unknown" };
    case "disconnected":
      return { tone: "destructive", label: "Disconnected" };
    case "needs_reauthorization":
      return { tone: "destructive", label: "Needs reauthorization" };
    case "gateway_balance_empty":
      return { tone: "destructive", label: "Gateway balance empty" };
  }
}

/** What the member reads beside the raw refusal. */
function detailSentence(budget: AiFundingStatus, id: SourceId) {
  const { until } = budget[id].availability;
  const at = until ? when(until) : "the next window";
  if (id === "paid")
    return `The AI Gateway account has no balance, so paid models stop until ${at}, trying one call each six-hour window. Add balance in Cloudflare, then retry.`;
  if (id === "plan") return null;
  return `${AI_FUNDING_SOURCES[id].label} was refused. Cubby skips it until ${at}, trying one call each six-hour window.`;
}

function FundingStatus({ verdict }: { verdict: Verdict }) {
  const { color, Icon } = TONE[verdict.tone];
  return (
    <EnumPill optionRole="status" color={color} icon={<Icon weight="fill" />}>
      {verdict.label}
    </EnumPill>
  );
}

/** The one-line funding summary features show, linking to System → Infra. */
export function AiFundingLine({ budget }: { budget: AiFundingStatus }) {
  return (
    <p className="text-xs text-muted-foreground tabular-nums">
      {SOURCES.map(({ id, source }) => (
        <Fragment key={id}>
          {source} {formatCurrency(budget[id].spentUsd)},{" "}
          {fundingVerdict(budget, id).label} ·{" "}
        </Fragment>
      ))}
      <Link
        to="/system/infra"
        search={{ view: "usage" }}
        hash="ai-funding"
        className="underline"
      >
        AI funding
      </Link>
    </p>
  );
}

/**
 * Background work spends credit and records refusals without touching this
 * query, so refresh when the member opens or returns to Infra.
 */
const aiFundingStatusQuery = () => ({
  ...aiFunding.status.queryOptions({}),
  refetchOnMount: true,
  refetchOnWindowFocus: true,
});

/**
 * Household-wide frontier AI funding (ADR 0027): one row per source with its
 * window spend, whether work can use it now, the raw refusal behind a
 * disclosure and the row's own recovery action.
 */
export function AiFundingSettings() {
  return (
    <div className="space-y-3">
      <Description size="xs">
        Cubby tries these funding sources in order. It moves to the next source
        after a refusal.
      </Description>
      <QuerySection title="AI funding" fallback={<FundingPlaceholder />}>
        <FundingSources />
      </QuerySection>
    </div>
  );
}

/** The funding table's rows and controls, with static boxes for its figures. */
function FundingPlaceholder() {
  return (
    <div aria-busy aria-label="Loading AI funding" className="space-y-2">
      <StaticTable
        rows={SOURCES}
        rowKey={(row) => row.id}
        className="min-w-3xl"
        columns={[
          {
            id: "source",
            header: "Funding",
            headClassName: "w-28",
            rowHeader: true,
            cell: (row) => row.source,
          },
          {
            id: "status",
            header: "Status",
            headClassName: "w-72",
            cell: () => <Skeleton className="h-5 w-24" />,
          },
          {
            id: "window",
            header: "This window",
            headClassName: "w-44",
            cell: () => <Skeleton className="h-3 w-24" />,
          },
          {
            id: "action",
            header: <span className="sr-only">Action</span>,
            cell: () => null,
          },
        ]}
      />
    </div>
  );
}

function FundingSources() {
  const queryClient = useQueryClient();
  const { data: budget, error } = useSuspenseQuery(aiFundingStatusQuery());
  const replace = (data: AiFundingStatus) => {
    queryClient.setQueryData(aiFunding.status.queryOptions({}).queryKey, data);
  };
  const retry = useActionMutation({
    mutationFn: () => aiFunding.resetFundingRefusal.mutationOptions(),
    success: "Cubby will try it on the next call",
    error: "Couldn't clear the refusal",
    onSuccess: replace,
  });
  const retryButton = (source: FundingRefusalSource, label: string) => (
    <Button
      type="button"
      size="sm"
      variant="outline"
      disabled={retry.isPending}
      onClick={() => retry.mutate({ source })}
    >
      {label}
    </Button>
  );
  const actions = (data: AiFundingStatus) => ({
    ...mapRecord(CREDIT_SOURCE_IDS, (id) =>
      data[id].state === "refused"
        ? retryButton(id, `Retry ${AI_FUNDING_SOURCES[id].label} now`)
        : null,
    ),
    ...(data.paid.state === "refused" && {
      paid: retryButton("paid", "Retry paid now"),
    }),
    ...(data.plan.state === "paused" && {
      plan: (
        <Button
          size="sm"
          variant="outline"
          nativeButton={false}
          render={
            <a href={CHATGPT_USAGE_URL} target="_blank" rel="noreferrer">
              Manage usage
            </a>
          }
        />
      ),
    }),
    ...((data.plan.state === "disconnected" ||
      data.plan.state === "needs_reauthorization") && {
      plan: (
        <Button
          size="sm"
          variant="outline"
          nativeButton={false}
          render={
            <Link to="/settings/connections" hash="chatgpt">
              {data.plan.state === "disconnected" ? "Connect" : "Reconnect"}
            </Link>
          }
        />
      ),
    }),
  });
  return (
    <Stack gap="md">
      {error ? <ErrorDisplay error={error} /> : null}
      <Stack gap="sm">
        <FundingTable budget={budget} actions={actions(budget)} />
        <p className="text-xs text-muted-foreground">
          This window ends {clock(budget.windowEnd)}.
          {budget.waiting.resumeAt
            ? ` ${waitingText(budget.waiting)} retry ${clock(budget.waiting.resumeAt)}.`
            : null}
        </p>
      </Stack>
    </Stack>
  );
}

type FundingRow = (typeof SOURCES)[number] & {
  verdict: Verdict;
  reason: string | null;
};

function FundingTable({
  budget,
  actions = {},
}: {
  budget: AiFundingStatus;
  /** Each source's recovery action, shown on its own row. */
  actions?: Partial<Record<SourceId, ReactNode>>;
}) {
  const [open, setOpen] = useState<ReadonlySet<SourceId>>(new Set());
  const rows: FundingRow[] = SOURCES.map((source) => ({
    ...source,
    verdict: fundingVerdict(budget, source.id),
    // A usable source keeps no stale diagnostic.
    reason: budget[source.id].availability.usable
      ? null
      : budget[source.id].reason,
  }));
  const detailId = (id: SourceId) => `ai-funding-${id}-details`;
  const toggle = (id: SourceId) => {
    const next = new Set(open);
    if (!next.delete(id)) next.add(id);
    setOpen(next);
  };
  const hasAnyAction = SOURCES.some((source) => Boolean(actions[source.id]));
  return (
    <StaticTable
      rows={rows}
      rowKey={(row) => row.id}
      // Phones scroll the table sideways rather than crushing its controls.
      className="min-w-3xl"
      cellClassName="tabular-nums"
      columns={[
        {
          id: "source",
          header: "Funding",
          headClassName: "w-28",
          rowHeader: true,
          cell: (row) => row.source,
        },
        {
          id: "status",
          header: "Status",
          headClassName: "w-72",
          cell: (row) => (
            <Row align="center" gap="sm">
              <FundingStatus verdict={row.verdict} />
              {row.reason ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  aria-expanded={open.has(row.id)}
                  aria-controls={detailId(row.id)}
                  aria-label={`${row.source} details`}
                  onClick={() => toggle(row.id)}
                  className="group/details text-muted-foreground"
                  data-open={open.has(row.id) || undefined}
                >
                  <ChevronRightIcon
                    aria-hidden
                    className="transition-transform duration-(--brand-motion-fast) ease-cozy group-data-open/details:rotate-90"
                  />
                  Details
                </Button>
              ) : null}
            </Row>
          ),
        },
        {
          id: "window",
          header: "This window",
          headClassName: hasAnyAction ? "w-44" : undefined,
          cell: (row) => (
            <span>{formatCurrency(budget[row.id].spentUsd)} spent</span>
          ),
        },
        ...(hasAnyAction
          ? [
              {
                id: "action",
                header: <span className="sr-only">Action</span>,
                cellClassName: "text-right",
                cell: (row: FundingRow) => actions[row.id] ?? null,
              },
            ]
          : []),
      ]}
      rowDetail={(row) =>
        row.reason && open.has(row.id) ? (
          // Sticky and viewport-bounded: on a phone the table scrolls
          // sideways, but the diagnostic stays readable in view.
          <div
            id={detailId(row.id)}
            className="sticky left-2 max-w-[calc(100vw-3rem)] space-y-1.5 py-0.5"
          >
            {detailSentence(budget, row.id) ? (
              <p className="max-w-prose text-muted-foreground">
                {detailSentence(budget, row.id)}
              </p>
            ) : null}
            <CodeBlock>
              <CodeBlockHeader
                label={`${row.source} response`}
                value={row.reason}
              />
              <CodeBlockContent>{row.reason}</CodeBlockContent>
            </CodeBlock>
          </div>
        ) : null
      }
    />
  );
}
