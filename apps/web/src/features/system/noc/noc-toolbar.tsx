import type { NocTopology } from "@cubby/schemas/observability";
import { ArrowClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowClockwise";
import { MagnifyingGlassIcon } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import { cn } from "cn";
import { type ReactNode, type Ref, useId } from "react";

import {
  formatCountdown,
  useSecondClock,
} from "~/features/run/run-health-model";
import { formatCompactRelative, formatInstant } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { Picker } from "~/ui/combobox/picker";
import { useDisplayNow } from "~/ui/hooks/use-display-now";
import { Button } from "~/ui/primitives/button";
import { Input } from "~/ui/primitives/input";
import { Kbd } from "~/ui/primitives/kbd";

import {
  earliestUnblockMs,
  hasFutureUnblock,
  isBlockedGate,
} from "../sources/provider-gate-model";
import {
  NOC_LENSES,
  NOC_WINDOWS,
  type NocLens,
  type NocWindow,
} from "./noc-model";

const LENS_LABEL = {
  flow: "Pipeline flow",
  health: "Health & stalls",
  quality: "Entity quality",
} as const satisfies Record<NocLens, string>;

const WINDOW_LABEL = {
  "24h": "24h",
  "7d": "7d",
  "30d": "30d",
  all: "All",
} as const satisfies Record<NocWindow, string>;

const LENS_OPTIONS = NOC_LENSES.map((lens, index) => ({
  value: lens,
  label: LENS_LABEL[lens],
  icon: (
    <span aria-hidden className="font-mono text-xs text-muted-foreground">
      {index + 1}
    </span>
  ),
}));

const WINDOW_OPTIONS = NOC_WINDOWS.map((window) => ({
  value: window,
  label: WINDOW_LABEL[window],
}));

function StatusPill({
  tone = "default",
  title,
  children,
}: {
  tone?: "default" | "warn" | "err" | "muted";
  title?: string;
  children: ReactNode;
}) {
  return (
    <span
      title={title}
      className={cn(
        "inline-flex h-5.5 shrink-0 items-center gap-1 rounded-[4px] border px-1.5 font-mono text-xs whitespace-nowrap tabular-nums",
        tone === "err"
          ? "border-destructive/40 text-destructive"
          : tone === "warn"
            ? "border-warning/40 text-warning"
            : tone === "muted"
              ? "border-border text-muted-foreground"
              : "border-border text-foreground",
      )}
    >
      {children}
    </span>
  );
}

/** How many provider gates are closed and, live, when the first one lifts. */
function BlockedGatesPill({
  gates,
}: {
  gates: NonNullable<NocTopology["data"]>["providerGates"];
}) {
  const ticking = hasFutureUnblock(gates, Date.now());
  const now = useSecondClock(ticking);
  const blocked = gates.filter(isBlockedGate);
  if (!blocked.length) return null;
  const earliest = earliestUnblockMs(gates, now);
  return (
    <StatusPill
      tone="warn"
      title={`${blocked.map((gate) => gate.label).join(", ")}${
        earliest === null
          ? ""
          : ` · first lifts ${formatInstant(new Date(earliest).toISOString(), "dateShortTime")}`
      }`}
    >
      {formatCount(blocked.length)} {blocked.length === 1 ? "gate" : "gates"}{" "}
      blocked
      {earliest === null ? "" : ` · ${formatCountdown(earliest, now)}`}
    </StatusPill>
  );
}

export function nightResumeLabel(meta: NocTopology["meta"]): string {
  return meta.quietHoursUntil
    ? `${formatInstant(meta.quietHoursUntil, "clock")} PT`
    : "07:00 PT";
}

/**
 * The studio strip: lens, vendor slice and window, the spotlight, then the
 * live read's freshness, Neon state, run summary and a manual refresh that
 * stays off while quiet hours let the database sleep.
 */
export function NocToolbar({
  topology,
  lens,
  onLensChange,
  window,
  onWindowChange,
  vendor,
  onVendorChange,
  spotlight,
  onSpotlightChange,
  spotlightRef,
  refreshing,
  onRefresh,
}: {
  topology: NocTopology;
  lens: NocLens;
  onLensChange: (lens: NocLens) => void;
  window: NocWindow;
  onWindowChange: (window: NocWindow) => void;
  vendor: string | undefined;
  onVendorChange: (vendor: string | undefined) => void;
  spotlight: string;
  onSpotlightChange: (query: string) => void;
  spotlightRef: Ref<HTMLInputElement>;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const now = useDisplayNow();
  const spotlightId = useId();
  const { meta, data } = topology;
  const neonAwake = data ? data.neonState === "awake" : !meta.nightMode;
  const summary = data?.summary;
  return (
    <div
      data-noc-toolbar=""
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-border bg-card px-3 py-1.5"
    >
      <Picker
        mode="segmented"
        label="Lens"
        options={LENS_OPTIONS}
        value={lens}
        onValueChange={(value) => {
          const next = NOC_LENSES.find((item) => item === value);
          if (next) onLensChange(next);
        }}
      />
      <Picker
        mode="choose"
        label="Vendor slice"
        placeholder="All vendors"
        clearable
        className="w-44"
        disabled={!data}
        options={(data?.availableVendors ?? []).map((item) => ({
          value: item.shortcode,
          label: item.name,
          hint: `${formatCount(item.emailCount)} mail · ${formatCount(item.purchaseCount)} buys`,
        }))}
        value={vendor ?? null}
        onValueChange={(value) => onVendorChange(value ?? undefined)}
      />
      <Picker
        mode="segmented"
        label="Time window"
        options={WINDOW_OPTIONS}
        value={window}
        onValueChange={(value) => {
          const next = NOC_WINDOWS.find((item) => item === value);
          if (next) onWindowChange(next);
        }}
      />
      <div className="relative flex w-52 min-w-0 items-center">
        <label htmlFor={spotlightId} className="sr-only">
          Spotlight nodes
        </label>
        <MagnifyingGlassIcon
          aria-hidden
          className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground"
        />
        <Input
          id={spotlightId}
          ref={spotlightRef}
          type="search"
          value={spotlight}
          placeholder="Spotlight · is:stalled"
          className="pr-7 pl-7"
          onChange={(event) => onSpotlightChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              onSpotlightChange("");
              event.currentTarget.blur();
            }
          }}
        />
        <Kbd className="absolute right-1.5">/</Kbd>
      </div>
      <div className="ml-auto flex flex-wrap items-center gap-1.5">
        <StatusPill tone={neonAwake ? "default" : "muted"}>
          Neon: {neonAwake ? "Awake" : "Sleeping"}
        </StatusPill>
        {meta.nightMode ? (
          <StatusPill tone="muted">
            Night cache (resumes {nightResumeLabel(meta)})
          </StatusPill>
        ) : meta.computedAt ? (
          <StatusPill
            tone="muted"
            title={formatInstant(meta.computedAt, "dateShortTime")}
          >
            Snapshot{" "}
            {now === undefined
              ? formatInstant(meta.computedAt, "clock")
              : formatCompactRelative(meta.computedAt, now)}
          </StatusPill>
        ) : null}
        {summary ? (
          <>
            <StatusPill>{formatCount(summary.activeRuns)} active</StatusPill>
            {summary.needsYouCount ? (
              <StatusPill tone="warn">
                {formatCount(summary.needsYouCount)} needs you
              </StatusPill>
            ) : null}
            <BlockedGatesPill gates={data?.providerGates ?? []} />
            {summary.upstream429Count ? (
              <StatusPill tone="err">
                {formatCount(summary.upstream429Count)}× 429
              </StatusPill>
            ) : null}
          </>
        ) : null}
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={meta.quietHoursActive || refreshing}
          title={
            meta.quietHoursActive
              ? `Quiet hours until ${nightResumeLabel(meta)}: the database stays asleep`
              : undefined
          }
          onClick={onRefresh}
        >
          <ArrowClockwiseIcon aria-hidden className="size-3.5" />
          {refreshing ? "Refreshing…" : "Refresh"}
          <Kbd>R</Kbd>
        </Button>
      </div>
    </div>
  );
}
