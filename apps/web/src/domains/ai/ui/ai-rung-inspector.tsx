import type { AiLadderOverview, AiModelPricingItem } from "@cubby/schemas/ai";
import { CHATGPT_USAGE_URL } from "@cubby/schemas/chatgpt";
import type { FundingRefusalSource } from "@cubby/schemas/mail-import-settings";
import { RUN_PURPOSE_LABEL } from "@cubby/schemas/run-fields";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo, useState } from "react";

import { RUN_PURPOSE_ICONS } from "~/entity/generated/run-purpose-icons.gen";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import {
  formatAiCost,
  formatCompactAiCost,
  formatCount,
  formatCurrency,
  formatDecimal,
  formatPercent,
} from "~/lib/number-format";
import { LivelineCard } from "~/ui/data-ink/liveline-chart";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Facts } from "~/ui/domain/facts";
import { StateBadge } from "~/ui/domain/state-badge";
import type { Icon } from "~/ui/icon";
import { ErrorIcon } from "~/ui/icons/error.gen";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { PendingIcon } from "~/ui/icons/pending.gen";
import { ProviderAnthropicIcon } from "~/ui/icons/provider-anthropic.gen";
import { ProviderCloudflareIcon } from "~/ui/icons/provider-cloudflare.gen";
import { ProviderGoogleIcon } from "~/ui/icons/provider-google.gen";
import { ProviderOpenaiIcon } from "~/ui/icons/provider-openai.gen";
import { ProviderTypesafeIcon } from "~/ui/icons/provider-typesafe.gen";
import { SuccessIcon } from "~/ui/icons/success.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import {
  CodeBlock,
  CodeBlockContent,
  CodeBlockHeader,
} from "~/ui/primitives/code-block";
import { EnumPill } from "~/ui/primitives/enum-pill";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Row } from "~/ui/surfaces/row";
import { SidePanel } from "~/ui/surfaces/side-panel";
import { Stack } from "~/ui/surfaces/stack";

import {
  BILLING_CHANNEL_LABELS,
  buildLivelineLatencyPoints,
  decisionBaseline,
  estimateDecisionCost,
  estimateRunBenchmarkCost,
  formatCompactRate,
  formatCoveredCostCell,
  providerDisplayName,
  type LadderPivotLeafRow,
} from "./ai-ladders-model";

export const PROVIDER_ICONS: Partial<Record<string, Icon>> = {
  openai: ProviderOpenaiIcon,
  anthropic: ProviderAnthropicIcon,
  "google-ai-studio": ProviderGoogleIcon,
  cloudflare: ProviderCloudflareIcon,
  typesafe: ProviderTypesafeIcon,
};

const PRICING_SOURCE_LABELS = {
  pi_sdk: "Provider SDK",
  "models.dev": "models.dev",
  provider_list: "Provider list",
} as const;

function RateValue({ value }: { value: number | null }) {
  const compact = formatCompactRate(value);
  if (value === null || value === 0) return <>{compact}</>;
  return <span title={`Exact: ${formatAiCost(value)} / 1M`}>{compact}</span>;
}

type FundedLiveStatus = Extract<
  LadderPivotLeafRow["liveStatus"],
  { kind: "funded" }
>;

function describeFundedStatus(
  status: FundedLiveStatus,
  compact: boolean,
): { color: string; icon: "success" | "pending" | "error"; label: string } {
  switch (status.blocker) {
    case null:
      return { color: "var(--positive)", icon: "success", label: "Usable" };
    case "provider_refused": {
      const label = status.until
        ? `${compact ? "Refused ·" : "Refused until"} ${formatInstant(status.until, "monthDayTime")}`
        : compact
          ? "Refused"
          : "Refused by provider";
      return { color: "var(--destructive)", icon: "error", label };
    }
    case "plan_limit": {
      const label = status.until
        ? `${compact ? "Limit ·" : "Usage limit · resets"} ${formatInstant(status.until, "monthDayTime")}`
        : "Usage limit";
      return {
        color: status.until ? "var(--warning)" : "var(--destructive)",
        icon: status.until ? "pending" : "error",
        label,
      };
    }
    case "disconnected":
      return {
        color: "var(--destructive)",
        icon: "error",
        label: "Disconnected",
      };
    case "needs_reauthorization":
      return {
        color: "var(--destructive)",
        icon: "error",
        label: compact ? "Reconnect" : "Needs reauthorization",
      };
  }
}

function renderStatusIcon(icon: "success" | "pending" | "error") {
  if (icon === "success") return <SuccessIcon weight="fill" />;
  if (icon === "pending") return <PendingIcon weight="fill" />;
  return <ErrorIcon weight="fill" />;
}

export function RungStatusPill({
  leaf,
  compact = false,
}: {
  leaf: LadderPivotLeafRow;
  compact?: boolean;
}) {
  const status = leaf.liveStatus;
  if (status.kind === "historical") {
    return (
      <Badge variant="outline" size="sm">
        Retired
      </Badge>
    );
  }
  if (status.kind === "postpaid") {
    const isWorkersAi = status.billingChannel === "workers_ai_postpaid";
    if (compact) {
      return (
        <span className="text-2xs whitespace-nowrap text-muted-foreground">
          {isWorkersAi ? "Workers AI postpaid" : "BYOK postpaid"}
        </span>
      );
    }
    return (
      <EnumPill
        optionRole="status"
        color="var(--positive)"
        icon={<SuccessIcon weight="fill" />}
      >
        {isWorkersAi ? "Postpaid · free pool" : "BYOK postpaid"}
      </EnumPill>
    );
  }
  const { color, icon, label } = describeFundedStatus(status, compact);
  return (
    <EnumPill optionRole="status" color={color} icon={renderStatusIcon(icon)}>
      {label}
    </EnumPill>
  );
}

export function RungRefusalAction({
  leaf,
  retrying,
  onRetrySource,
  compact = false,
  stopPropagation = false,
}: {
  leaf: LadderPivotLeafRow;
  retrying: boolean;
  onRetrySource: (source: FundingRefusalSource) => void;
  compact?: boolean;
  stopPropagation?: boolean;
}) {
  const liveStatus = leaf.liveStatus;
  if (liveStatus.kind !== "funded") return null;
  if (
    liveStatus.sourceId !== "plan" &&
    liveStatus.blocker === "provider_refused"
  ) {
    return (
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={retrying}
        onClick={(event) => {
          if (stopPropagation) event.stopPropagation();
          onRetrySource(liveStatus.sourceId as FundingRefusalSource);
        }}
      >
        {compact ? "Retry" : "Retry now"}
      </Button>
    );
  }
  if (liveStatus.sourceId === "plan" && liveStatus.blocker === "plan_limit") {
    return (
      <Button
        size="sm"
        variant="outline"
        nativeButton={false}
        onClick={
          stopPropagation ? (event) => event.stopPropagation() : undefined
        }
        render={
          <a href={CHATGPT_USAGE_URL} target="_blank" rel="noreferrer">
            {compact ? "Usage" : "Manage usage"}
            <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
            <span className="sr-only"> (opens in new tab)</span>
          </a>
        }
      />
    );
  }
  if (
    liveStatus.sourceId === "plan" &&
    (liveStatus.blocker === "disconnected" ||
      liveStatus.blocker === "needs_reauthorization")
  ) {
    return (
      <Button
        size="sm"
        variant="outline"
        nativeButton={false}
        onClick={
          stopPropagation ? (event) => event.stopPropagation() : undefined
        }
        render={
          <Link to="/settings/connections" hash="chatgpt">
            {liveStatus.blocker === "disconnected" ? "Connect" : "Reconnect"}
          </Link>
        }
      />
    );
  }
  return null;
}

function statusPillForRung(leaf: LadderPivotLeafRow) {
  return <RungStatusPill leaf={leaf} />;
}

function RateCardSection({
  pricings,
  overview,
}: {
  pricings: readonly AiModelPricingItem[];
  overview: AiLadderOverview;
}) {
  const decisions = useMemo(
    () => decisionBaseline(overview.pricing.items, overview.summary),
    [overview.pricing.items, overview.summary],
  );
  if (pricings.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        No published list rate in catalog for this model.
      </p>
    );
  }
  return (
    <Stack gap="sm">
      <StaticTable
        rows={pricings}
        rowKey={(item) => `${item.provider}:${item.model}`}
        columns={(col) => [
          col.text("Model", (item) => item.model, {
            rowHeader: true,
            truncate: "code",
          }),
          col.text(
            "In / 1M",
            (item) => <RateValue value={item.inputPerMillion} />,
            {
              numeric: true,
            },
          ),
          col.text(
            "Out / 1M",
            (item) => <RateValue value={item.outputPerMillion} />,
            {
              numeric: true,
            },
          ),
          col.text(
            "Cache rd",
            (item) =>
              item.cacheReadPerMillion != null ? (
                <RateValue value={item.cacheReadPerMillion} />
              ) : (
                "—"
              ),
            { numeric: true },
          ),
        ]}
      />
      {pricings.map((item) => {
        const estDecisions = estimateDecisionCost(item, decisions);
        const runEstimates =
          item.role === "chat"
            ? overview.benchmarks
                .map((bench) => ({
                  bench,
                  cost: estimateRunBenchmarkCost(item, bench),
                }))
                .filter((entry) => entry.cost !== null)
            : [];

        const hasNotes =
          item.tiers.length > 0 ||
          item.neuronsPerMillionInputTokens != null ||
          estDecisions !== null ||
          runEstimates.length > 0 ||
          item.pricingSource !== null;
        if (!hasNotes) return null;

        return (
          <Stack
            key={item.model}
            gap="xs"
            className="text-xs text-muted-foreground"
          >
            {item.chatTiers.length > 0 || item.pricingSource ? (
              <p>
                <span className="font-mono text-foreground">{item.model}</span>
                {item.chatTiers.length > 0
                  ? ` · tiers: ${item.chatTiers.join(", ")}`
                  : ""}
                {item.pricingSource
                  ? ` · source: ${PRICING_SOURCE_LABELS[item.pricingSource]}`
                  : ""}
              </p>
            ) : null}
            {item.neuronsPerMillionInputTokens != null ? (
              <p>
                Workers AI meter:{" "}
                <span className="font-mono text-foreground tabular-nums">
                  {formatCount(item.neuronsPerMillionInputTokens)}
                </span>{" "}
                neurons / 1M input tokens
              </p>
            ) : null}
            {item.tiers.map((tier) => (
              <p key={tier.inputTokensAbove}>
                Above {formatCount(tier.inputTokensAbove)} input tokens:{" "}
                {formatAiCost(tier.inputPerMillion)} in /{" "}
                {formatAiCost(tier.outputPerMillion)} out per 1M
              </p>
            ))}
            {estDecisions !== null && decisions ? (
              <p>
                Est. / 1k decisions:{" "}
                <span
                  className="font-mono text-foreground tabular-nums"
                  title={`Exact: ${formatAiCost(estDecisions)}`}
                >
                  {formatCompactAiCost(estDecisions)}
                </span>{" "}
                (avg of {formatCount(decisions.calls)} calls)
              </p>
            ) : null}
            {runEstimates.length > 0 ? (
              <div className="flex flex-wrap gap-2 pt-0.5">
                {runEstimates.map(({ bench, cost }) => {
                  const PurposeIcon = RUN_PURPOSE_ICONS[bench.purpose];
                  return (
                    <Badge
                      key={bench.purpose}
                      variant="secondary"
                      size="sm"
                      title={`Avg of ${formatCount(bench.runs)} runs (${formatDecimal(bench.calls / bench.runs, 1)} calls/run) · Exact: ${cost !== null ? formatAiCost(cost) : "unpriced"}`}
                    >
                      <PurposeIcon aria-hidden="true" className="mr-1 size-3" />
                      {RUN_PURPOSE_LABEL[bench.purpose]}:{" "}
                      {cost !== null ? formatCompactAiCost(cost) : "—"}
                    </Badge>
                  );
                })}
              </div>
            ) : null}
          </Stack>
        );
      })}
    </Stack>
  );
}

function LatestCallStatusBadge({ status }: { status: string }) {
  return status === "failed" ? (
    <StateBadge option={{ label: "Failed", stage: "stuck" }} phase="needs" />
  ) : (
    <StateBadge
      option={{ label: "Succeeded", stage: "done" }}
      phase="finished"
    />
  );
}

export function AiRungInspector({
  leaf,
  overview,
  retrying,
  onRetrySource,
  onClose,
  onPrev,
  onNext,
}: {
  leaf: LadderPivotLeafRow;
  overview: AiLadderOverview;
  retrying: boolean;
  onRetrySource: (source: FundingRefusalSource) => void;
  onClose: () => void;
  onPrev?: () => void;
  onNext?: () => void;
}) {
  const [live, setLive] = useState(false);
  const recentFilter = useMemo(() => ({ rung: leaf.id }), [leaf.id]);
  const recentQuery = useQuery({
    ...ai.usageRecent.queryOptions({ limit: 50, filters: recentFilter }),
    refetchInterval: live ? 5_000 : false,
  });
  const recentCalls = useMemo(
    () => recentQuery.data?.items ?? [],
    [recentQuery.data],
  );
  const livelinePoints = useMemo(
    () => buildLivelineLatencyPoints(recentCalls),
    [recentCalls],
  );
  const latestDuration = livelinePoints.at(-1)?.value ?? 0;
  const livelineWindowSecs = useMemo(() => {
    const first = livelinePoints[0]?.time;
    const last = livelinePoints.at(-1)?.time;
    if (first === undefined || last === undefined) return 60;
    const updatedSec =
      recentQuery.dataUpdatedAt > 0
        ? Math.floor(recentQuery.dataUpdatedAt / 1000)
        : last;
    const anchor = live ? Math.max(last, updatedSec) : last;
    return Math.max(60, anchor - first + 10);
  }, [livelinePoints, live, recentQuery.dataUpdatedAt]);
  const chargedCovered = formatCoveredCostCell(
    leaf.totals.chargedCost,
    leaf.totals.chargedUnpricedCount,
    leaf.totals,
  );
  const standardCovered = formatCoveredCostCell(
    leaf.totals.standardCost,
    leaf.totals.standardUnpricedCount,
    leaf.totals,
  );

  const { liveStatus } = leaf;
  const ProviderIcon = PROVIDER_ICONS[leaf.provider];
  const refusalAction = (
    <RungRefusalAction
      leaf={leaf}
      retrying={retrying}
      onRetrySource={onRetrySource}
    />
  );

  const eyebrow = [
    leaf.position
      ? `#${leaf.position} · ${leaf.ladderLabel}`
      : leaf.ladderLabel,
    BILLING_CHANNEL_LABELS[leaf.billingChannel],
  ].join(" · ");

  return (
    <SidePanel
      label={`${leaf.label} rung inspector`}
      icon={
        ProviderIcon ? (
          <ProviderIcon
            aria-hidden="true"
            className="mt-0.5 size-4 text-muted-foreground"
          />
        ) : undefined
      }
      eyebrow={eyebrow}
      title={leaf.label}
      code={leaf.primaryModel}
      headerRow={
        <Row gap="xs" align="center" wrap className="pt-1 pointer-coarse:gap-3">
          {statusPillForRung(leaf)}
          {leaf.includedCap ? (
            <Badge
              variant="outline"
              size="sm"
              title="Free-only callers (such as field suggestions) stop at this rung and never fall through to paid BYOK."
            >
              Free-only stop
            </Badge>
          ) : null}
          {refusalAction}
        </Row>
      }
      onClose={onClose}
      onPrev={onPrev}
      onNext={onNext}
    >
      <Stack gap="md" className="p-4">
        <Facts
          layout="list"
          facts={[
            {
              label: `Calls (${overview.days}d)`,
              value: formatCount(leaf.totals.calls),
            },
            {
              label: "Charged",
              value:
                leaf.totals.calls > 0 ? (
                  <span title={chargedCovered.title}>
                    {chargedCovered.display}
                  </span>
                ) : (
                  "—"
                ),
            },
            {
              label: "Standard equiv",
              value:
                leaf.totals.calls > 0 ? (
                  <span title={standardCovered.title}>
                    {standardCovered.display}
                  </span>
                ) : (
                  "—"
                ),
            },
            {
              label: "Saved",
              value:
                leaf.totals.comparedCalls > 0
                  ? formatCurrency(leaf.totals.savings, 2, { fixedCents: true })
                  : "—",
            },
            {
              label:
                overview.days > overview.rawRetentionDays
                  ? `Error rate (${overview.rawRetentionDays}d raw)`
                  : "Error rate",
              value:
                leaf.errorRate !== null
                  ? `${formatPercent(leaf.errorRate)} (${formatCount(leaf.failedCalls)}/${formatCount(leaf.observedCalls)})`
                  : "—",
            },
            {
              label:
                overview.days > overview.rawRetentionDays
                  ? `p95 latency (${overview.rawRetentionDays}d raw)`
                  : "p95 latency",
              value:
                leaf.p95DurationMs !== null
                  ? formatDuration(leaf.p95DurationMs)
                  : "—",
            },
            ...(liveStatus.kind === "funded"
              ? [
                  {
                    label: "6h window equiv",
                    value: formatCurrency(liveStatus.windowSpentUsd, 2, {
                      fixedCents: true,
                    }),
                  },
                ]
              : []),
            {
              label: "Provider",
              value: providerDisplayName(leaf.provider),
            },
          ]}
        />

        {liveStatus.kind === "funded" && liveStatus.reason ? (
          <Stack gap="xs">
            <h3 className="text-xs font-semibold text-muted-foreground">
              Active funding refusal
            </h3>
            <CodeBlock>
              <CodeBlockHeader
                label="Provider response"
                value={liveStatus.reason}
              />
              <CodeBlockContent className="max-h-36 overflow-y-auto overscroll-contain text-xs break-words whitespace-pre-wrap">
                {liveStatus.reason}
              </CodeBlockContent>
            </CodeBlock>
          </Stack>
        ) : null}

        <Stack gap="xs">
          <h3 className="text-xs font-semibold text-muted-foreground">
            Recent call latency
          </h3>
          {recentQuery.error ? (
            <InlineLoadFailure
              title="recent call latency"
              error={recentQuery.error}
              isRetrying={recentQuery.isFetching}
              onRetry={async () => {
                await recentQuery.refetch();
              }}
            />
          ) : recentQuery.isLoading ? (
            <Skeleton
              className="h-28 w-full"
              aria-label="Loading recent call latency"
            />
          ) : (
            <LivelineCard
              key={live ? leaf.id : `${leaf.id}:${recentQuery.dataUpdatedAt}`}
              ariaLabel={`Recent call latency for ${leaf.label}`}
              title="Call duration"
              detail={
                recentCalls.length > 0
                  ? `${formatCount(recentCalls.length)} recent calls${live ? " · Live (5s)" : " · Snapshot"}`
                  : undefined
              }
              data={livelinePoints}
              value={latestDuration}
              window={livelineWindowSecs}
              paused={!live}
              onPausedChange={(nextPaused) => setLive(!nextPaused)}
              emptyText="No recent calls in retention window"
              formatValue={(ms) => formatDuration(ms)}
              referenceLine={
                leaf.p95DurationMs !== null
                  ? {
                      value: leaf.p95DurationMs,
                      label: `p95 ${formatDuration(leaf.p95DurationMs)}`,
                    }
                  : undefined
              }
              height={110}
              allowPauseToggle
            />
          )}
        </Stack>

        <Stack gap="xs">
          <h3 className="text-xs font-semibold text-muted-foreground">
            Published rates &amp; estimates
          </h3>
          <RateCardSection pricings={leaf.modelPricings} overview={overview} />
        </Stack>

        {!recentQuery.error ? (
          <Stack gap="xs">
            <h3 className="text-xs font-semibold text-muted-foreground">
              Latest calls ({formatCount(recentCalls.length)})
            </h3>
            {recentCalls.length === 0 ? (
              recentQuery.isLoading ? (
                <LoadingLine label="Loading recent calls…" />
              ) : (
                <p className="text-xs text-muted-foreground">
                  No recent calls recorded for this rung.
                </p>
              )
            ) : (
              <StaticTable
                rows={recentCalls.slice(0, 12)}
                rowKey={(entry) => entry.id}
                columns={(col) => [
                  col.text("Feature", (entry) => entry.feature, {
                    rowHeader: true,
                    truncate: true,
                  }),
                  col.text("Status", (entry) => (
                    <LatestCallStatusBadge status={entry.status} />
                  )),
                  col.text("Dur", (entry) => formatDuration(entry.durationMs), {
                    numeric: true,
                  }),
                  col.text(
                    "At",
                    (entry) => formatInstant(entry.createdAt, "clock"),
                    { numeric: true },
                  ),
                ]}
              />
            )}
          </Stack>
        ) : null}
      </Stack>
    </SidePanel>
  );
}
