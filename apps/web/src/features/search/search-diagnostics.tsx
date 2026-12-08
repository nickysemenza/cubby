import type { SearchResultGroup } from "@cubby/schemas/search";
import { useState } from "react";

import { copyTextWithToast } from "~/lib/clipboard";
import { roundTo } from "~/lib/round-to";
import { Button } from "~/ui/primitives/button";
import { Spinner } from "~/ui/primitives/spinner";
import { Disclosure } from "~/ui/surfaces/disclosure";

import type { SearchLaneId, SearchLaneMetrics } from "./use-search-lane-timing";

interface DiagnosticsProps {
  lanes: SearchLaneMetrics[];
  countsByKind?: Record<string, number>;
}

const cacheLabels = {
  memory: "mem",
  edge: "edge",
  ask: "ask",
  provider: "ai",
  none: "",
};
const countFields = [
  "directCount",
  "fuzzyCount",
  "candidateCount",
  "returnedCount",
  "unindexedCount",
] as const;
const chipClass = "rounded-sm bg-muted px-1 text-xs text-muted-foreground";
const ms = (value: number) => `${Math.round(value)}ms`;
const shortLabels = {
  lexical: "Lex",
  semantic: "Sem",
  photos: "Photos",
  documents: "Docs",
};

function LaneTiming({
  lane,
  compact = false,
}: {
  lane: SearchLaneMetrics;
  compact?: boolean;
}) {
  const d = lane.diagnostics;
  const cache = d?.cacheStatus && cacheLabels[d.cacheStatus];
  const info = [
    lane.detail === "Client cache" ? "client cache" : undefined,
    d && `${ms(d.totalMs)} srv`,
    compact && cache,
    compact && d?.directCount !== undefined && `${d.directCount} direct`,
  ].filter(Boolean);
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap">
      <strong className="font-medium text-foreground">
        {compact ? shortLabels[lane.id] : lane.label}
      </strong>
      {lane.state === "pending" && (
        <Spinner size="sm" className="motion-reduce:animate-none" />
      )}
      {lane.state !== "ready" && <span>{lane.state}</span>}
      {lane.clientMs !== null && <span>{ms(lane.clientMs)}</span>}
      {info.length > 0 && (
        <span className="text-muted-foreground">
          {compact ? `(${info.join(" · ")})` : `· ${info.join(" · ")}`}
        </span>
      )}
      {!compact && cache && <span className={chipClass}>{cache}</span>}
      {!compact && d && <span className={chipClass}>{d.readPolicy}</span>}
      {d?.usedFuzzy && (
        <span className="rounded-sm bg-warning-surface px-1 text-warning-ink">
          Fuzzy fallback · {d.fuzzyCount ?? 0} rows
        </span>
      )}
      {(d?.unindexedCount ?? 0) > 0 && (
        <span className="rounded-sm bg-info-surface px-1 text-info">
          {d!.unindexedCount} not yet indexed
        </span>
      )}
    </span>
  );
}

function LaneDetails({
  lane,
  countsByKind,
}: {
  lane: SearchLaneMetrics;
  countsByKind?: Record<string, number>;
}) {
  const d = lane.diagnostics;

  return (
    <section
      aria-label={`${lane.label} diagnostics`}
      className="space-y-1.5 border-t border-border py-2 font-mono text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>
          {lane.label} · {lane.state}
          {lane.detail && ` · ${lane.detail}`}
        </span>
        <Button
          size="sm"
          variant="ghost"
          type="button"
          onClick={() =>
            void copyTextWithToast(
              JSON.stringify({ ...lane, countsByKind }, null, 2),
              "Copied query diagnostics",
            )
          }
        >
          Copy JSON
        </Button>
      </div>
      {d && (
        <>
          {d.stages.length > 0 && (
            <ol>
              {d.stages.map((stage) => (
                <li
                  key={stage.name}
                  className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 py-0.5"
                >
                  <span className="break-words">{stage.name}</span>
                  <span>{ms(stage.durationMs)}</span>
                  {stage.detail && (
                    <span className="col-span-2 break-words text-muted-foreground">
                      {stage.detail}
                    </span>
                  )}
                </li>
              ))}
            </ol>
          )}
          <dl className="space-y-0.5 break-words text-muted-foreground">
            {d.parsedTerms && (
              <div>
                <dt className="inline">Parsed terms · </dt>
                <dd className="inline">{d.parsedTerms.join(" · ")}</dd>
              </div>
            )}
            {d.tsQuery && (
              <div>
                <dt className="inline">tsQuery · </dt>
                <dd className="inline">{d.tsQuery}</dd>
              </div>
            )}
            <div className="flex flex-wrap gap-x-3">
              {countFields.map(
                (name) =>
                  d[name] !== undefined && (
                    <div key={name}>
                      <dt className="inline">{name} </dt>
                      <dd className="inline">{d[name]}</dd>
                    </div>
                  ),
              )}
            </div>
          </dl>
        </>
      )}
      {countsByKind && (
        <p className="break-words text-muted-foreground">
          Counts by kind ·{" "}
          {Object.entries(countsByKind)
            .map(([kind, count]) => `${kind} ${count}`)
            .join(" · ") || "0"}
        </p>
      )}
    </section>
  );
}

export function SearchDiagnosticsBar({
  lanes,
  countsByKind,
}: DiagnosticsProps) {
  const [selected, setSelected] = useState<SearchLaneId | null>(null);
  const lane = lanes.find((item) => item.id === selected);
  const active = lanes.filter(
    (item) => item.state !== "idle" && item.state !== "skipped",
  );
  // Rebase the waterfall to the earliest active fetch in the current wave so
  // background refetches (e.g. window focus minutes later) do not crush every
  // bar into the right edge of the track.
  const timed = active.filter((item) => item.detail !== "Client cache");
  const originSource = timed.length > 0 ? timed : active;
  const origin =
    originSource.length > 0
      ? Math.min(...originSource.map((item) => item.startedAtOffsetMs))
      : 0;
  const end = Math.max(
    1,
    ...active.map(
      (item) =>
        Math.max(0, item.startedAtOffsetMs - origin) +
        (item.clientMs ?? item.diagnostics?.totalMs ?? 0),
    ),
  );
  return (
    <section
      aria-label="Search timings"
      className="space-y-2 rounded-md border border-border bg-card px-3 py-2 font-mono text-xs tabular-nums"
    >
      <div className="flex flex-wrap gap-1">
        {lanes.map((item) => (
          <button
            type="button"
            key={item.id}
            aria-expanded={item.id === selected}
            title={`Inspect ${item.label} query`}
            className="rounded-sm border border-border px-1.5 py-1 hover:bg-muted aria-expanded:bg-accent"
            onClick={() => setSelected(item.id === selected ? null : item.id)}
          >
            <LaneTiming lane={item} />
          </button>
        ))}
      </div>
      {active.length > 0 && (
        <div aria-label="Lane timing waterfall" className="space-y-0.5">
          {active.map((item) => {
            const offset = Math.max(0, item.startedAtOffsetMs - origin);
            const duration = item.clientMs ?? item.diagnostics?.totalMs ?? 0;
            const description = `${item.label} starts at +${ms(offset)}, ${item.clientMs === null ? item.state : ms(duration)}`;
            return (
              <div
                key={item.id}
                title={description}
                className="grid grid-cols-[4rem_minmax(0,1fr)] items-center gap-2"
              >
                <span className="text-muted-foreground">{item.label}</span>
                <span className="sr-only">{description}</span>
                <div
                  aria-hidden="true"
                  className="relative h-1.5 overflow-hidden rounded-sm bg-muted"
                >
                  <span
                    className="absolute inset-y-0 min-w-px rounded-sm bg-primary/70"
                    style={{
                      left: `min(calc(100% - 1px), ${(100 * offset) / end}%)`,
                      width: `${(100 * duration) / end}%`,
                    }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
      {lane && (
        <LaneDetails
          key={lane.id}
          lane={lane}
          countsByKind={lane.id === "lexical" ? countsByKind : undefined}
        />
      )}
    </section>
  );
}

export function SearchDiagnosticsCompactBar({
  lanes,
  countsByKind,
}: DiagnosticsProps) {
  return (
    <Disclosure
      trace
      className="min-w-0 border-t border-border bg-muted/20 px-3 py-1 font-mono text-xs tabular-nums"
      summary={
        <span className="block overflow-x-auto whitespace-nowrap">
          <span className="sr-only">Inspect search timings </span>
          {lanes.map((lane, index) => (
            <span key={lane.id}>
              {index > 0 && " · "}
              <LaneTiming lane={lane} compact />
            </span>
          ))}
        </span>
      }
    >
      <div className="max-h-48 overflow-y-auto">
        {lanes.map((lane) => (
          <LaneDetails
            key={lane.id}
            lane={lane}
            countsByKind={lane.id === "lexical" ? countsByKind : undefined}
          />
        ))}
      </div>
    </Disclosure>
  );
}

export function SearchScoreChips({ group }: { group: SearchResultGroup }) {
  const hit = group.kind === "product" ? group.bestMatch : group.primary;
  const scores = hit.scores;
  const role =
    group.kind === "product"
      ? group.matchedActivity.some((activity) => activity.id === hit.id)
        ? "activity"
        : "anchor"
      : group.linkedProduct
        ? "activity"
        : undefined;
  const chips = [
    scores?.tier !== undefined && `T${scores.tier}`,
    scores?.textRank !== undefined && `ts ${roundTo(scores.textRank, 3)}`,
    scores?.trigramSimilarity !== undefined &&
      `sim ${roundTo(scores.trigramSimilarity, 3)}`,
    scores?.vectorSimilarity !== undefined &&
      `vec ${roundTo(scores.vectorSimilarity, 3)}`,
    scores?.rerankScore !== undefined && `rr ${roundTo(scores.rerankScore, 3)}`,
    hit.matchField,
    role,
  ];
  return (
    <span
      aria-label="Score provenance"
      className="flex flex-wrap gap-1 font-mono tabular-nums"
    >
      {chips.map(
        (value) =>
          value && (
            <span className={chipClass} key={value}>
              {value}
            </span>
          ),
      )}
    </span>
  );
}
