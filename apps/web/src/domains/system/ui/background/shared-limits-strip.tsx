import type {
  BackgroundOverview,
  BackgroundOverviewData,
} from "@cubby/schemas/background-overview";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { GATE_STATUS_LABEL } from "~/domains/system/ui/sources/provider-gate-model";
import { formatCompactRelative, formatInstant } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { formatCount } from "~/lib/number-format";
import { NightModeIcon } from "~/ui/icons/night-mode.gen";
import { RefreshIcon } from "~/ui/icons/refresh.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";

type Meta = BackgroundOverview["meta"];
type SharedLimits = BackgroundOverviewData["sharedLimits"];
type InputComputedAt = BackgroundOverviewData["inputComputedAt"];

const INPUT_LABELS: readonly [keyof InputComputedAt, string][] = [
  ["sources", "Sources"],
  ["quality", "Quality"],
  ["pulse", "Pulse"],
  ["mailSearches", "Mail searches"],
  ["mailAccounts", "Mail imports"],
  ["itemizationAccounts", "Itemization"],
  ["productAccounts", "Product research"],
  ["paymentMatch", "Payments"],
  ["activeParcels", "Parcels"],
];

function oldestInput(inputComputedAt: InputComputedAt) {
  let oldestIso: string | null = null;
  let oldestMs = Number.POSITIVE_INFINITY;
  const unavailable: string[] = [];
  for (const [key, label] of INPUT_LABELS) {
    const iso = inputComputedAt[key];
    if (iso === undefined) continue;
    if (iso === null) {
      unavailable.push(label);
      continue;
    }
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && ms < oldestMs) {
      oldestMs = ms;
      oldestIso = iso;
    }
  }
  return { oldestIso, unavailable };
}

/**
 * Quiet top line showing how old the totals are (`inputComputedAt`), live
 * `activeNow.total` (or "Unavailable"), and the quiet-hours copy timestamp at
 * night. Never renders a refresh button during quiet hours so nothing can wake
 * Postgres overnight.
 */
export function BackgroundFreshnessBar({
  meta,
  data,
  refreshing,
  onRefresh,
}: {
  meta: Meta;
  data: BackgroundOverviewData | null;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const now = useDisplayNow();
  const isNight = meta.nightMode || meta.quietHoursActive;
  const inputs = data ? oldestInput(data.inputComputedAt) : null;

  const formatAge = (iso: string) =>
    now === undefined
      ? formatInstant(iso, "dateShortTime")
      : formatCompactRelative(iso, now);

  return (
    <div
      data-testid="background-freshness-bar"
      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border pb-3 text-xs text-muted-foreground"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {isNight ? (
          <span className="inline-flex items-center gap-1 font-medium text-warning-ink">
            <NightModeIcon aria-hidden className="size-3.5 shrink-0" />
            <span>
              {meta.computedAt
                ? `Quiet-hours copy from ${formatInstant(meta.computedAt, "dateShortTime")}`
                : "Quiet hours"}
              {meta.quietHoursUntil
                ? ` · Live reads resume ${formatInstant(meta.quietHoursUntil, "clock")}`
                : ""}
            </span>
          </span>
        ) : null}

        {inputs?.oldestIso ? (
          <span
            title={formatInstant(inputs.oldestIso, "timestampExact")}
            className="font-mono tabular-nums"
          >
            Totals from {formatAge(inputs.oldestIso)}
          </span>
        ) : data ? (
          <span>Totals: Unavailable</span>
        ) : null}

        {inputs && inputs.unavailable.length > 0 ? (
          <span className="inline-flex items-center gap-1 text-warning-ink">
            <WarningIcon aria-hidden className="size-3 shrink-0" />
            <span>Unavailable: {inputs.unavailable.join(", ")}</span>
          </span>
        ) : null}

        {data ? (
          <span className="font-mono tabular-nums">
            Active now:{" "}
            {data.activeNow.total === null ? (
              <span className="text-foreground">Unavailable</span>
            ) : (
              <span className="text-foreground">
                {formatCount(data.activeNow.total)}
              </span>
            )}
          </span>
        ) : null}
      </div>

      {!isNight ? (
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={refreshing}
          onClick={onRefresh}
        >
          <RefreshIcon aria-hidden className="size-3" />
          {refreshing ? "Refreshing…" : "Refresh"}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * Five-cell shared-limits strip (`AI slots`, `Quiet hours`, `Providers`,
 * `Chrome`, `Questions for you`) rendered directly from server strings.
 */
export function SharedLimitsStrip({
  limits,
  onOpenProviders,
}: {
  limits: SharedLimits;
  onOpenProviders?: () => void;
}) {
  const { coordinatorSlots, quietHours, providerGates, chrome, openQuestions } =
    limits;

  const blockedGates = providerGates.filter(
    (g) => g.status !== "open" && g.status !== "disconnected",
  );
  const openGateCount = providerGates.filter((g) => g.status === "open").length;
  const firstBlocked = blockedGates[0] ?? null;

  const slotsUsed = coordinatorSlots.used;
  const slotMax = coordinatorSlots.max;

  return (
    <section
      aria-label="Shared limits"
      className="grid grid-cols-2 overflow-hidden rounded-sheet bg-sheet shadow-sheet md:grid-cols-5"
    >
      {/* 1. AI slots */}
      <div className="col-span-2 min-w-0 p-3 md:col-span-1">
        <div className="text-xs text-muted-foreground">AI slots</div>
        <div className="mt-1 font-mono text-sm font-semibold text-foreground tabular-nums">
          {slotsUsed === null
            ? "Unavailable"
            : `${formatCount(slotsUsed)} of ${formatCount(slotMax)} in use`}
        </div>
        {slotsUsed !== null && slotMax > 0 ? (
          <div aria-hidden className="my-2 flex gap-1">
            {Array.from({ length: slotMax }, (_, index) => {
              const filled = index < slotsUsed;
              return (
                <span
                  key={index}
                  className={cn(
                    "h-2 flex-1 rounded-chip",
                    filled
                      ? "bg-running"
                      : "bg-transparent ring-1 ring-hairline-strong ring-inset",
                  )}
                />
              );
            })}
          </div>
        ) : null}
        <p className="mt-1 text-xs leading-4 text-foreground-secondary">
          Automatic mail import can use{" "}
          <span className="font-mono tabular-nums">
            {formatCount(coordinatorSlots.mailImportAutoMax)}
          </span>
        </p>
      </div>

      {/* 2. Quiet hours */}
      <div className="min-w-0 border-t border-border p-3 md:border-t-0 md:border-l">
        <div className="text-xs text-muted-foreground">Quiet hours</div>
        <div
          className={cn(
            "mt-1 text-sm font-semibold",
            quietHours.active ? "text-warning-ink" : "text-foreground",
          )}
        >
          {quietHours.active ? "On now" : "Off now"}
        </div>
        <p className="mt-1 text-xs leading-4 text-foreground-secondary">
          {quietHours.summary}
        </p>
      </div>

      {/* 3. Providers */}
      <div className="min-w-0 border-t border-l border-border p-3 md:border-t-0">
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>Providers</span>
          {onOpenProviders ? (
            <button
              type="button"
              onClick={onOpenProviders}
              className="rounded-chip text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              Details
            </button>
          ) : null}
        </div>
        <div
          className={cn(
            "mt-1 text-sm font-semibold",
            blockedGates.length > 0 ? "text-warning-ink" : "text-foreground",
          )}
        >
          {providerGates.length === 0
            ? "Unavailable"
            : firstBlocked
              ? `${firstBlocked.label} ${GATE_STATUS_LABEL[firstBlocked.status].toLowerCase()}`
              : "All open"}
        </div>
        <p className="mt-1 text-xs leading-4 text-foreground-secondary">
          {providerGates.length === 0
            ? "Provider status unavailable"
            : firstBlocked
              ? [
                  firstBlocked.blockedUntil
                    ? `Retries ${formatInstant(firstBlocked.blockedUntil, "monthDayTime")}`
                    : GATE_STATUS_LABEL[firstBlocked.status],
                  blockedGates.length > 1
                    ? `+${formatCount(blockedGates.length - 1)} more blocked`
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")
              : `${formatCount(openGateCount)} of ${formatCount(providerGates.length)} open`}
        </p>
      </div>

      {/* 4. Chrome */}
      <div className="min-w-0 border-t border-border p-3 md:border-t-0 md:border-l">
        <div className="text-xs text-muted-foreground">Chrome</div>
        <div className="mt-1 font-mono text-sm font-semibold text-foreground tabular-nums">
          {chrome.connectedBrowsers > 0
            ? `${formatCount(chrome.connectedBrowsers)} connected`
            : "Not connected"}
        </div>
        <p className="mt-1 text-xs leading-4 text-foreground-secondary">
          {chrome.summary}
        </p>
      </div>

      {/* 5. Questions for you */}
      <div className="min-w-0 border-t border-l border-border p-3 md:border-t-0">
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>Questions for you</span>
          <Link
            to="/work"
            search={{ tab: "decide" }}
            className="rounded-chip text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            Decide
          </Link>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <span className="font-mono text-sm font-semibold text-foreground tabular-nums">
            {openQuestions.totalCount === null
              ? "Unavailable"
              : `${formatCount(openQuestions.totalCount)} open`}
          </span>
          {openQuestions.alertCount !== null && openQuestions.alertCount > 0 ? (
            <Badge
              variant="signal"
              size="xs"
              radius="full"
              className="font-mono tabular-nums"
            >
              {formatCount(openQuestions.alertCount)} urgent
            </Badge>
          ) : null}
        </div>
        <p className="mt-1 text-xs leading-4 text-foreground-secondary">
          {openQuestions.summary}
        </p>
      </div>
    </section>
  );
}
