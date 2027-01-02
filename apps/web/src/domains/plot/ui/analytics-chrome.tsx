import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import type { ReactNode } from "react";

import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { Picker } from "~/ui/forms/picker";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { buttonVariants } from "~/ui/primitives/button";
import { Row } from "~/ui/surfaces/row";

import type { buildExploreSearch } from "./plot-format";
import {
  ANALYTICS_RANGE_PRESETS,
  type AnalyticsRangeId,
  type AnalyticsWindow,
} from "./use-analytics-window";

/**
 * The shared `30D · 90D · 6M · YTD · 1Y · All` segmented range picker, with
 * optional custom from/to pickers, bound to a `useAnalyticsWindow` result.
 */
export function AnalyticsRangeControls({
  analyticsWindow,
  label,
  showDates = false,
  ranges,
}: {
  analyticsWindow: AnalyticsWindow;
  label: string;
  showDates?: boolean;
  /** Subset of the shared presets, for hubs whose source caps the span. */
  ranges?: readonly AnalyticsRangeId[];
}) {
  const options = ANALYTICS_RANGE_PRESETS.filter(
    (preset) => !ranges || ranges.includes(preset.id),
  );
  return (
    <Row gap="xs" align="center" className="flex-wrap">
      <Picker
        mode="segmented"
        compact
        label={label}
        value={analyticsWindow.range}
        onValueChange={(id) => {
          const preset = options.find((r) => r.id === id);
          if (preset) analyticsWindow.setRange(preset.id);
        }}
        options={options.map((r) => ({ value: r.id, label: r.label }))}
      />
      {showDates ? (
        <div className="grid w-full grid-cols-1 items-center gap-1.5 min-[380px]:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] sm:flex sm:w-auto sm:flex-wrap sm:items-center sm:gap-1">
          <div className="min-w-0 sm:w-[152px]">
            <DatePickerInput
              value={analyticsWindow.dateFrom}
              onChange={(val) => val && analyticsWindow.setFrom(val)}
              placeholder="From"
            />
          </div>
          <span
            className="hidden text-xs text-muted-foreground min-[380px]:inline"
            aria-hidden="true"
          >
            →
          </span>
          <div className="min-w-0 sm:w-[152px]">
            <DatePickerInput
              value={analyticsWindow.dateTo}
              onChange={(val) => val && analyticsWindow.setTo(val)}
              placeholder="To"
            />
          </div>
        </div>
      ) : null}
    </Row>
  );
}

/**
 * Shared bare analytics toolbar strip matching Cash Flow's Orchard chrome:
 * segmented window/scope pickers on the left, quiet "Open in Explore" link
 * pinned on the right.
 */
export function AnalyticsToolbar({
  children,
  exploreSearch,
  className,
}: {
  children: ReactNode;
  exploreSearch?: ReturnType<typeof buildExploreSearch>;
  className?: string;
}) {
  return (
    <Row
      align="center"
      gap="sm"
      className={cn("min-h-9 flex-wrap border-b border-border pb-3", className)}
    >
      {children}
      {exploreSearch ? (
        <Link
          to="/explore"
          search={exploreSearch}
          aria-label="Open in Explore"
          className={cn(
            buttonVariants({ size: "sm", variant: "ghost" }),
            "ms-auto shrink-0 gap-1.5 text-muted-foreground hover:text-foreground",
          )}
        >
          <span className="sm:hidden">Explore</span>
          <span className="hidden sm:inline">Open in Explore</span>
          <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
        </Link>
      ) : null}
    </Row>
  );
}
