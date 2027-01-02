import { Link } from "@tanstack/react-router";

import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { Button } from "~/ui/primitives/button";
import { Disclosure } from "~/ui/surfaces/disclosure";

import { WorkEntryStatus } from "./work-casebook";
import { type WorkEntry } from "./work-ledger-model";
import { WorkSourcePause } from "./work-source-pause";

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
  const names = new Set(["Mail", "Chrome", "Shop", ...counts.keys()]);
  const selected = sources.filter((source) => source.resource === resource);
  return (
    <div className="grid min-w-0 gap-2">
      <div
        aria-label="Sources"
        role="group"
        className="flex min-w-0 gap-2 overflow-x-auto border-b border-hairline-soft pb-1"
      >
        {[...names].map((name) => {
          const current = sources.filter((source) => source.resource === name);
          const status =
            current.find((source) => source.state === "off") ??
            current.find((source) => source.state === "waiting") ??
            current[0];
          const count = counts.get(name);
          return (
            <button
              key={name}
              type="button"
              aria-pressed={resource === name}
              onClick={() => onFilter(resource === name ? undefined : name)}
              className="flex min-h-11 shrink-0 flex-col items-start justify-center rounded-chip px-3 py-2 text-left hover:bg-fill-1 focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-fill-2"
            >
              <span className="text-xs font-semibold text-foreground-strong">
                {name}
                {count !== undefined && (
                  <span className="ml-2 font-mono text-muted-foreground">
                    {count}
                  </span>
                )}
              </span>
              <small className="text-xs text-muted-foreground">
                {status?.stateLabel ??
                  (count
                    ? status?.next ?? "Work available"
                    : coverage
                      ? "No loaded work"
                      : "Status unavailable")}
              </small>
            </button>
          );
        })}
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
