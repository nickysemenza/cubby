import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { formatCount } from "~/lib/number-format";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Button } from "~/ui/primitives/button";
import { Disclosure } from "~/ui/surfaces/disclosure";

import { WorkEntryStatus } from "./work-casebook";
import { type WorkEntry } from "./work-ledger-model";
import { WorkSourcePause } from "./work-source-pause";

function failedGoalSource(entry: WorkEntry) {
  if (entry.kind !== "goal") return undefined;
  return (
    entry.goal.sources.find(
      (source) => source.state === "failed" || source.state === "unknown",
    ) ?? entry.goal.sources.find((source) => source.blocker !== null)
  );
}

function sourceSeverity(entry: WorkEntry): number {
  if (entry.kind === "goal") {
    if (entry.goal.state === "failed" || entry.goal.state === "unknown")
      return 0;
    const child = failedGoalSource(entry);
    if (child && (child.state === "failed" || child.state === "unknown"))
      return 0;
    if (entry.goal.blocker || child?.blocker) return 1;
    if (entry.goal.state === "paused" || entry.goal.state === "off") return 2;
    if (entry.goal.state === "running") return 3;
    if (entry.goal.state === "waiting") return 4;
    return 5;
  }
  if (entry.kind === "schedule" && entry.job.outcome === "failed") return 0;
  if (entry.state === "off") return 2;
  if (entry.state === "active") return 3;
  return 4;
}

function isSourceWarning(entry: WorkEntry | undefined): boolean {
  if (!entry) return false;
  if (entry.kind === "goal") {
    return (
      entry.goal.state === "failed" ||
      entry.goal.state === "unknown" ||
      entry.goal.blocker !== null ||
      failedGoalSource(entry) !== undefined
    );
  }
  return entry.kind === "schedule" && entry.job.outcome === "failed";
}

function sourceChipSubtitle(
  status: WorkEntry | undefined,
  count: number | undefined,
  coverage: boolean,
): string {
  if (status?.kind === "goal") {
    if (status.goal.state === "failed" || status.goal.state === "unknown") {
      return status.goal.stateLabel;
    }
    const child = failedGoalSource(status);
    if (child) return child.stateLabel;
  }
  return (
    status?.stateLabel ??
    (count
      ? (status?.next ?? "Work available")
      : coverage
        ? "No loaded work"
        : "Status unavailable")
  );
}

export function WorkSourceStrip({
  entries,
  sources,
  resource,
  coverage,
  onFilter,
  onSelect,
}: {
  entries: readonly WorkEntry[];
  sources: readonly WorkEntry[];
  resource?: string;
  coverage: boolean;
  onFilter: (resource?: string) => void;
  onSelect: (entry: WorkEntry) => void;
}) {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    counts.set(entry.resource, (counts.get(entry.resource) ?? 0) + 1);
  }
  const warningSources = sources
    .filter((source) => isSourceWarning(source))
    .map((source) => source.resource);
  const names = new Set([
    "Mail",
    "Chrome",
    "Shop",
    ...counts.keys(),
    ...warningSources,
  ]);
  const selected = sources.filter((source) => source.resource === resource);
  return (
    <div className="grid min-w-0 gap-2">
      <div className="relative min-w-0">
        <fieldset
          aria-label="Sources"
          className="m-0 flex min-w-0 gap-2 overflow-x-auto border-0 border-b border-hairline-soft p-0 pr-6 pb-1"
        >
          {[...names].map((name) => {
            const current = sources
              .filter((source) => source.resource === name)
              .sort((a, b) => sourceSeverity(a) - sourceSeverity(b));
            const status = current[0];
            const warning = isSourceWarning(status);
            const count = counts.get(name);
            const subtitle = sourceChipSubtitle(status, count, coverage);
            return (
              <button
                key={name}
                type="button"
                aria-pressed={resource === name}
                onClick={() => onFilter(resource === name ? undefined : name)}
                className="flex min-h-11 shrink-0 flex-col items-start justify-center rounded-control px-3 py-2 text-left outline-none hover:bg-fill-1 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-pressed:bg-fill-2"
              >
                <span className="text-xs font-semibold text-foreground-strong">
                  {name}
                  {count !== undefined && (
                    <span className="ml-2 font-mono text-muted-foreground tabular-nums">
                      {formatCount(count)}
                    </span>
                  )}
                </span>
                <small
                  className={cn(
                    "inline-flex items-center gap-1 text-xs",
                    warning
                      ? "font-medium text-warning-ink"
                      : "text-muted-foreground",
                  )}
                >
                  {warning ? (
                    <WarningIcon aria-hidden className="size-3 shrink-0" />
                  ) : null}
                  {subtitle}
                </small>
              </button>
            );
          })}
        </fieldset>
        <div
          aria-hidden
          className="pointer-events-none absolute inset-y-0 right-0 w-6 bg-gradient-to-l from-canvas to-transparent"
        />
      </div>
      {resource && (
        <div className="grid gap-2 rounded-sheet border border-hairline-soft px-3 py-2 text-sm">
          {selected.map((source) => (
            <div
              key={source.key}
              className="flex flex-wrap items-start justify-between gap-2"
            >
              <div>
                <p className="font-medium">{source.title}</p>
                <p className="text-muted-foreground">
                  <ShortcodeProse>
                    {source.next ?? source.explanation}
                  </ShortcodeProse>
                </p>
              </div>
              <Button
                size="xs"
                variant="outline"
                onClick={() => onSelect(source)}
              >
                Source details
              </Button>
            </div>
          ))}
          {(resource === "Mail" || resource === "Shop") && (
            <WorkSourcePause source={resource} />
          )}
          {resource === "Chrome" && (
            <Link
              to="/system/background"
              search={{ view: "retailers" }}
              className="w-fit text-link hover:underline"
            >
              Chrome captures
            </Link>
          )}
        </div>
      )}
      {sources.length > 0 && (
        <Disclosure summary="Scans and recurring jobs">
          <ul className="divide-y divide-hairline-soft">
            {sources.map((source) => (
              <li
                key={source.key}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1 text-sm"
              >
                <Button
                  size="sm"
                  variant="link"
                  onClick={() => onSelect(source)}
                >
                  {source.title}
                </Button>
                <WorkEntryStatus entry={source} />
                <span className="text-xs text-muted-foreground">
                  <ShortcodeProse>
                    {source.next ?? source.explanation}
                  </ShortcodeProse>
                </span>
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
    </div>
  );
}
