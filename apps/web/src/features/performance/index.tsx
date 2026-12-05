import { ArrowCounterClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowCounterClockwise";
import { ClipboardIcon } from "@phosphor-icons/react/dist/csr/Clipboard";
import { MinusIcon } from "@phosphor-icons/react/dist/csr/Minus";
import { PauseIcon } from "@phosphor-icons/react/dist/csr/Pause";
import { PlayIcon } from "@phosphor-icons/react/dist/csr/Play";
import { PulseIcon } from "@phosphor-icons/react/dist/csr/Pulse";
import { SelectionIcon } from "@phosphor-icons/react/dist/csr/Selection";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useRouterState } from "@tanstack/react-router";
import { cn } from "cn";
import { type ComponentProps, useEffect, useState } from "react";
import { toast } from "sonner";

import { copyText } from "~/lib/clipboard";
import {
  type PerfSnapshot,
  reset,
  type SlowEvent,
  setPaused,
  snapshot,
  startCollectors,
  stopCollectors,
} from "~/lib/perf/perf-store";
import { StaticTable } from "~/ui/data-table/static-table";
import { EmptyState } from "~/ui/feedback/empty-state";
import { Row } from "~/ui/layout/row";
import { Stack } from "~/ui/layout/stack";
import { Button } from "~/ui/primitives/button";
import { type Fact, Facts } from "~/ui/records/facts";

import { type LiveQueryStats, readLiveQueryStats } from "./use-query-stats";

type Corner = "top-left" | "top-right" | "bottom-left" | "bottom-right";
const CORNERS: Corner[] = [
  "bottom-left",
  "bottom-right",
  "top-right",
  "top-left",
];
const CORNER_CLASS = {
  "top-left": "top-2 left-2",
  "top-right": "top-2 right-2",
  // Bottom corners clear the Machinery lens bar.
  "bottom-left": "bottom-8 left-2",
  "bottom-right": "bottom-8 right-2",
} satisfies Record<Corner, string>;

type Tab = "WASM" | "Queries" | "Renders" | "Runtime" | "Vitals" | "Slow";
const TABS: Tab[] = ["Slow", "WASM", "Queries", "Renders", "Runtime", "Vitals"];

const ms = (n: number) => `${n.toFixed(1)}ms`;

/** The overlay's dense table: hairline rows and unweighted headers. */
function PerfTable<T>({
  rowClassName,
  ...props
}: ComponentProps<typeof StaticTable<T>> & { rowClassName?: string }) {
  return (
    <StaticTable
      {...props}
      className="w-full table-auto"
      headClassName="font-normal"
      rowClassName={cn("border-t border-border/30", rowClassName)}
    />
  );
}

/**
 * The Machinery lens's Perf panel. Recording happens at the source (wasm.ts,
 * PerfProfiler, useQueryStats; render and WASM tables fill only with the
 * `perfOverlay` flag on); the lens bar runs the runtime collectors and this
 * polls a snapshot every 500ms.
 */
function PerfPanel({ onClose }: { onClose: () => void }) {
  const [corner, setCorner] = useState<Corner>("bottom-left");
  const [minimized, setMinimized] = useState(false);
  const [tab, setTab] = useState<Tab>("Slow");
  const [paused, setPausedState] = useState(false);
  const [snap, setSnap] = useState<PerfSnapshot>(() => snapshot());
  const queryClient = useQueryClient();
  const [live, setLive] = useState<LiveQueryStats>(() =>
    readLiveQueryStats(queryClient),
  );
  // Single poll refreshes both the perf snapshot and the live query counts, so
  // nothing calls setState inside React Query's notify cascade (which would warn
  // about updating other components mid-render).
  useEffect(() => {
    const id = setInterval(() => {
      setSnap(snapshot());
      setLive(readLiveQueryStats(queryClient));
    }, 500);
    return () => clearInterval(id);
  }, [queryClient]);

  const cycleCorner = () =>
    setCorner(CORNERS[(CORNERS.indexOf(corner) + 1) % CORNERS.length]!);
  const togglePause = () => {
    const next = !paused;
    setPausedState(next);
    setPaused(next);
  };

  const copyReport = async () => {
    const report = {
      capturedAt: new Date().toISOString(),
      url: window.location.pathname,
      viewport: { w: window.innerWidth, h: window.innerHeight },
      live,
      ...snapshot(),
    };
    const json = JSON.stringify(report, null, 2);
    if (await copyText(json)) {
      toast.success("Perf report copied as JSON");
      return;
    }
    // A third tier the shared helper doesn't have, and shouldn't: when both
    // clipboard paths are blocked, the report is still recoverable because
    // this surface has a console to dump it to.
    console.log("[perf] report:\n", json);
    toast.message("Clipboard blocked — perf report logged to console");
  };

  if (minimized) {
    return (
      <Row
        as="button"
        type="button"
        align="center"
        gap="snug"
        onClick={() => setMinimized(false)}
        className={cn(
          "fixed z-[60] border border-[var(--border)] bg-card px-2 py-1 font-mono text-xs",
          CORNER_CLASS[corner],
        )}
      >
        <PulseIcon className="size-3 text-primary" />
        {snap.runtime.fps} fps
      </Row>
    );
  }

  return (
    <div
      className={cn(
        "fixed z-[60] flex max-h-[70vh] w-80 flex-col overflow-hidden border border-[var(--border)] bg-card font-mono text-xs",
        CORNER_CLASS[corner],
      )}
    >
      {/* Header */}
      <Row
        align="center"
        gap="xs"
        className="border-b border-border/60 bg-muted/40 px-2 py-1"
      >
        <PulseIcon className="size-3 text-primary" />
        <span className="font-semibold">perf</span>
        <span className="text-muted-foreground">·</span>
        <span
          className={cn(
            snap.runtime.fps < 30
              ? "text-destructive"
              : "text-muted-foreground",
          )}
        >
          {snap.runtime.fps}fps
        </span>
        <Row align="center" gap="tight" className="ml-auto">
          <IconBtn title="Copy report as JSON" onClick={copyReport}>
            <ClipboardIcon className="size-3" />
          </IconBtn>
          <IconBtn title={paused ? "Resume" : "Pause"} onClick={togglePause}>
            {paused ? (
              <PlayIcon className="size-3" />
            ) : (
              <PauseIcon className="size-3" />
            )}
          </IconBtn>
          <IconBtn title="Reset" onClick={reset}>
            <ArrowCounterClockwiseIcon className="size-3" />
          </IconBtn>
          <IconBtn title="Move" onClick={cycleCorner}>
            <SelectionIcon className="size-3" />
          </IconBtn>
          <IconBtn title="Minimize" onClick={() => setMinimized(true)}>
            <MinusIcon className="size-3" />
          </IconBtn>
          <IconBtn title="Close Perf panel" onClick={onClose}>
            <XIcon className="size-3" />
          </IconBtn>
        </Row>
      </Row>

      {/* Tabs */}
      <div className="flex border-b border-border/60">
        {TABS.map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setTab(t)}
            className={cn(
              "flex-1 px-1 py-1 text-xs font-medium transition-colors",
              tab === t
                ? "bg-primary/10 font-semibold text-primary"
                : "text-muted-foreground hover:bg-muted/50",
            )}
          >
            {t}
          </button>
        ))}
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-1.5" /* tight */>
        {tab === "Slow" && <SlowTab snap={snap} />}
        {tab === "WASM" && <WasmTab snap={snap} />}
        {tab === "Queries" && <QueriesTab snap={snap} live={live} />}
        {tab === "Renders" && <RendersTab snap={snap} />}
        {tab === "Runtime" && <RuntimeTab snap={snap} />}
        {tab === "Vitals" && <VitalsTab snap={snap} />}
      </div>
    </div>
  );
}

function IconBtn({
  title,
  onClick,
  children,
}: {
  title: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      title={title}
      aria-label={title}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

function Empty({ label }: { label: string }) {
  return <EmptyState size="inline">{label}</EmptyState>;
}

function Bar({ pct, tone = 1 }: { pct: number; tone?: number }) {
  return (
    <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
      <div
        className="h-full rounded-full"
        style={{
          width: `${Math.min(100, pct)}%`,
          backgroundColor: `var(--chart-${tone})`,
        }}
      />
    </div>
  );
}

const SLOW_TONE = {
  query: 1,
  mutation: 5,
  wasm: 2,
  render: 4,
} satisfies Record<SlowEvent["kind"], number>;
const SLOW_TAG = {
  query: "qry",
  mutation: "mut",
  wasm: "wasm",
  render: "rndr",
} satisfies Record<SlowEvent["kind"], string>;

/** Chronological log of jank events (≥16ms) across WASM, queries and renders. */
function SlowTab({ snap }: { snap: PerfSnapshot }) {
  const events = snap.slowest;
  if (events.length === 0)
    return <Empty label="No jank (≥16ms) yet — interact or load a page." />;
  const now = performance.now();
  return (
    <PerfTable
      rows={events}
      rowKey={(e) => `${e.at}-${e.kind}-${e.label}-${e.ms}`}
      hideHeader
      columns={[
        {
          id: "column-0",
          header: null,
          cellClassName: "py-0.5 pr-1 align-middle",
          cell: (e) => (
            <span
              className="text-3xs font-semibold"
              style={{ color: `var(--chart-${SLOW_TONE[e.kind]})` }}
            >
              {SLOW_TAG[e.kind]}
            </span>
          ),
        },
        {
          id: "column-1",
          header: null,
          cellProps: (e) => ({ className: "truncate py-0.5", title: e.label }),
          cell: (e) => e.label,
        },
        {
          id: "column-2",
          header: null,
          cellClassName:
            "pl-1 text-right text-2xs whitespace-nowrap text-muted-foreground",
          cell: (e) => <>{Math.round((now - e.at) / 1000)}s</>,
        },
        {
          id: "column-3",
          header: null,
          cellProps: (e) => ({
            className: cn(
              "pl-1 text-right font-semibold whitespace-nowrap",
              e.ms > 100 ? "text-destructive" : "text-warning-ink",
            ),
          }),
          cell: (e) => ms(e.ms),
        },
      ]}
    />
  );
}

function WasmTab({ snap }: { snap: PerfSnapshot }) {
  const rows = Object.entries(snap.wasm).sort(
    (a, b) => b[1].executions - a[1].executions,
  );
  if (rows.length === 0)
    return <Empty label="No WASM calls yet — load a recipe." />;
  return (
    <Stack gap="xs">
      <div className="px-1 text-2xs text-muted-foreground">
        cache: {snap.cacheSize} entries
      </div>
      <PerfTable
        rows={rows}
        rowKey={([name]) => name}
        columns={[
          {
            id: "column-0",
            header: "method",
            cellClassName: "truncate py-0.5",
            cell: ([name, s]) => (
              <>
                {name}
                {s.throws > 0 && (
                  <span
                    className="ml-1 text-3xs text-destructive"
                    title={`${s.throws} executions threw (uncached, re-run each call)`}
                  >
                    ⚠{s.throws}
                  </span>
                )}
              </>
            ),
          },
          {
            id: "column-1",
            header: "calls",
            headClassName: "text-right",
            cellClassName: "text-right",
            cell: ([, s]) => s.executions,
          },
          {
            id: "column-2",
            header: "avg",
            headClassName: "text-right",
            cellClassName: "text-right text-muted-foreground",
            cell: ([, s]) => {
              const avg = s.executions > 0 ? s.totalMs / s.executions : 0;
              return ms(avg);
            },
          },
          {
            id: "column-3",
            header: "max",
            headClassName: "text-right",
            cellProps: ([, s]) => ({
              className: cn(
                "text-right",
                s.maxMs > 16 ? "text-destructive" : "text-muted-foreground",
              ),
            }),
            cell: ([, s]) => ms(s.maxMs),
          },
          {
            id: "column-4",
            header: "hit%",
            headClassName: "text-right",
            cellClassName: "text-right",
            cell: ([, s]) => {
              const lookups = s.hits + s.misses;
              const hitPct = lookups > 0 ? (s.hits / lookups) * 100 : null;
              return hitPct === null ? "—" : `${hitPct.toFixed(0)}%`;
            },
          },
        ]}
      />
    </Stack>
  );
}

function QueriesTab({
  snap,
  live,
}: {
  snap: PerfSnapshot;
  live: LiveQueryStats;
}) {
  const rows = Object.entries(snap.queries).sort(
    (a, b) => b[1].fetches - a[1].fetches,
  );
  return (
    <Stack gap="xs">
      <Row gap="sm" className="px-1 text-2xs">
        <span
          className={cn(
            live.inFlight > 0 ? "text-primary" : "text-muted-foreground",
          )}
        >
          {live.inFlight} in-flight
        </span>
        <span className="text-muted-foreground">{live.total} cached</span>
        {live.mutationsPending > 0 && (
          <span className="text-warning-ink">{live.mutationsPending} mut</span>
        )}
      </Row>
      {rows.length === 0 ? (
        <Empty label="No operations recorded yet." />
      ) : (
        <>
          <PerfTable
            rows={rows}
            rowKey={([key]) => key}
            columns={[
              {
                id: "column-0",
                header: "operation",
                cellProps: ([, stat]) => ({
                  className: "max-w-36 truncate py-0.5",
                  title: stat.operation,
                }),
                cell: ([, stat]) => (
                  <>
                    <span className="mr-1 text-3xs font-medium text-muted-foreground">
                      {stat.transport}
                    </span>
                    {stat.operation}
                    {stat.lastOperationId && (
                      <span
                        className="ml-1 text-3xs text-muted-foreground"
                        title="Most recent operation ID"
                      >
                        {stat.lastOperationId}
                      </span>
                    )}
                    {stat.fanout && (
                      <span className="ml-1 rounded-sm bg-destructive/15 px-1 text-3xs text-destructive">
                        N+1
                      </span>
                    )}
                  </>
                ),
              },
              {
                id: "column-1",
                header: "f/r/c/e",
                headProps: {
                  className: "text-right",
                  title: "fetch/reuse/cancel/error",
                },
                cellClassName: "text-right text-2xs whitespace-nowrap",
                cell: ([, stat]) => (
                  <>
                    {stat.fetches}/{stat.reuses}/{stat.cancelled}/{stat.errors}
                  </>
                ),
              },
              {
                id: "column-2",
                header: "avg",
                headClassName: "text-right",
                cellClassName: "text-right text-muted-foreground",
                cell: ([, stat]) =>
                  ms(stat.fetches > 0 ? stat.totalMs / stat.fetches : 0),
              },
              {
                id: "column-3",
                header: "max",
                headClassName: "text-right",
                cellClassName: "text-right text-muted-foreground",
                cell: ([, stat]) => ms(stat.maxMs),
              },
            ]}
          />
          <div className="px-1 pt-1 text-3xs text-muted-foreground">
            Hydrated/cache baselines may predate this browser recorder. H ={" "}
            {rows.reduce((total, [, stat]) => total + stat.hydrated, 0)}.
          </div>
        </>
      )}
      {snap.mutations.length > 0 && (
        <div className="border-t border-border/50 pt-1">
          <div className="px-1 text-2xs font-semibold text-muted-foreground">
            recent mutations
          </div>
          <PerfTable
            rows={snap.mutations.slice(0, 8)}
            rowKey={(mutation) => `${mutation.id}-${mutation.at}`}
            hideHeader
            columns={[
              {
                id: "column-0",
                header: null,
                cellProps: (mutation) => ({
                  className: "max-w-44 truncate py-0.5",
                  title: mutation.operation,
                }),
                cell: (mutation) => (
                  <>
                    <span className="mr-1 text-3xs font-medium text-muted-foreground">
                      {mutation.transport}
                    </span>
                    {mutation.operation}
                  </>
                ),
              },
              {
                id: "column-1",
                header: null,
                cellProps: (mutation) => ({
                  className: cn(
                    "text-right text-2xs",
                    mutation.outcome === "error" && "text-destructive",
                    mutation.outcome === "cancelled" && "text-warning",
                  ),
                }),
                cell: (mutation) => mutation.outcome,
              },
              {
                id: "column-2",
                header: null,
                cellClassName: "text-right text-muted-foreground",
                cell: (mutation) => ms(mutation.durationMs),
              },
            ]}
          />
        </div>
      )}
    </Stack>
  );
}

function RendersTab({ snap }: { snap: PerfSnapshot }) {
  const rows = Object.entries(snap.renders).sort(
    (a, b) => b[1].count - a[1].count,
  );
  // React <Profiler> is a no-op in the production build, so renders are dev-only.
  const caveat = import.meta.env.DEV
    ? "dev build · render times ~2–4× prod"
    : "Renders are only captured in dev builds.";
  if (rows.length === 0) {
    return (
      <Empty
        label={
          import.meta.env.DEV
            ? "No profiled renders yet — load a page."
            : caveat
        }
      />
    );
  }
  const maxCount = rows[0]![1].count;
  return (
    <div>
      <PerfTable
        rows={rows}
        rowKey={([id]) => id}
        rowClassName="align-top"
        columns={[
          {
            id: "column-0",
            header: "component",
            cellClassName: "py-0.5",
            cell: ([id, s]) => (
              <>
                <Row align="center" gap="xs">
                  <span className="truncate">{id}</span>
                  {s.lastPhase && (
                    <span
                      className={cn(
                        "shrink-0 rounded-sm px-1 text-3xs",
                        s.lastPhase === "nested-update"
                          ? "bg-destructive/15 text-destructive"
                          : "text-muted-foreground",
                      )}
                    >
                      {s.lastPhase}
                    </span>
                  )}
                </Row>
                <Bar
                  pct={(s.count / maxCount) * 100}
                  tone={s.count > 10 ? 4 : 3}
                />
              </>
            ),
          },
          {
            id: "column-1",
            header: "renders",
            headClassName: "text-right",
            cellClassName: "text-right font-semibold",
            cell: ([, s]) => s.count,
          },
          {
            id: "column-2",
            header: "avg",
            headClassName: "text-right",
            cellClassName: "text-right text-muted-foreground",
            cell: ([, s]) => ms(s.count > 0 ? s.totalMs / s.count : 0),
          },
          {
            id: "column-3",
            header: "max",
            headClassName: "text-right",
            cellClassName: "text-right text-muted-foreground",
            cell: ([, s]) => ms(s.maxMs),
          },
        ]}
      />
      <div className="px-1 pt-1 text-3xs text-muted-foreground">{caveat}</div>
    </div>
  );
}

/** Runtime and vitals read as one property list; a breached budget is destructive. */
function MetricFacts({
  metrics,
}: {
  metrics: readonly (Fact & { bad?: boolean })[];
}) {
  return (
    <Facts
      layout="list"
      className="p-1"
      facts={metrics.map(({ bad, ...fact }) => ({
        ...fact,
        tone: bad ? "destructive" : undefined,
      }))}
    />
  );
}

function RuntimeTab({ snap }: { snap: PerfSnapshot }) {
  const { fps, longTasks, heapUsedMB } = snap.runtime;
  const navigation = snap.navigation;
  const lastCommandSearch = snap.commandSearch.records.at(-1);
  const navigationAvg =
    navigation.count > 0 ? navigation.totalMs / navigation.count : null;
  return (
    <MetricFacts
      metrics={[
        { label: "FPS", value: String(fps), bad: fps < 30 },
        { label: "Long tasks", value: String(longTasks), bad: longTasks > 0 },
        {
          label: "JS heap",
          value: heapUsedMB === null ? "n/a" : `${heapUsedMB} MB`,
        },
        {
          label: "Navigation avg",
          value: navigationAvg === null ? "…" : ms(navigationAvg),
          bad: navigationAvg !== null && navigationAvg > 1000,
        },
        {
          label: `Last: ${navigation.last?.routeId}`,
          value: navigation.last ? ms(navigation.last.durationMs) : undefined,
          bad: (navigation.last?.durationMs ?? 0) > 3000,
        },
        {
          label: `Command-K ${lastCommandSearch?.phase}`,
          value: lastCommandSearch
            ? ms(lastCommandSearch.durationMs)
            : undefined,
          bad:
            lastCommandSearch?.phase === "lexical" &&
            lastCommandSearch.durationMs > 400,
        },
      ]}
    />
  );
}

function VitalsTab({ snap }: { snap: PerfSnapshot }) {
  const { lcp, inp, cls } = snap.vitals;
  return (
    <MetricFacts
      metrics={[
        {
          label: "LCP",
          value: lcp === null ? "…" : `${lcp}ms`,
          bad: lcp !== null && lcp > 2500,
        },
        {
          label: "INP",
          value: inp === null ? "…" : `${inp}ms`,
          bad: inp !== null && inp > 200,
        },
        {
          label: "CLS",
          value: cls === null ? "…" : cls.toFixed(3),
          bad: cls !== null && cls > 0.1,
        },
      ]}
    />
  );
}

/**
 * The Machinery lens bar: one hairline row pinned to the bottom with the
 * route, live frame rate and query counts, a synthetic-data notice outside
 * production, the Perf panel and a way to System. It owns the runtime
 * collectors while the lens is on.
 */
export function MachineryLensBar({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const [panel, setPanel] = useState(false);
  const [fps, setFps] = useState(() => snapshot().runtime.fps);
  const [live, setLive] = useState<LiveQueryStats>(() =>
    readLiveQueryStats(queryClient),
  );
  useEffect(() => {
    startCollectors();
    const id = setInterval(() => {
      setFps(snapshot().runtime.fps);
      setLive(readLiveQueryStats(queryClient));
    }, 1000);
    return () => {
      clearInterval(id);
      stopCollectors();
    };
  }, [queryClient]);
  return (
    <>
      <section
        aria-label="Machinery lens"
        data-machinery-lens-bar
        className="fixed inset-x-0 bottom-0 z-[60] flex h-6 items-center gap-3 overflow-x-auto border-t border-border bg-card px-2 font-mono text-xs whitespace-nowrap text-muted-foreground tabular-nums print:hidden"
      >
        <span className="font-sans font-semibold text-foreground">
          Machinery lens
        </span>
        {import.meta.env.DEV ? (
          <span className="rounded-sm bg-warning-surface px-1 font-sans text-warning-ink">
            Synthetic data
          </span>
        ) : null}
        <span className="min-w-0 truncate text-foreground" title="Route">
          {pathname}
        </span>
        <span className={cn(fps > 0 && fps < 30 && "text-destructive")}>
          {fps} fps
        </span>
        <span title="Queries fetching / cached">
          {live.inFlight}/{live.total} queries
        </span>
        {live.mutationsPending > 0 ? (
          <span>{live.mutationsPending} writes</span>
        ) : null}
        <span className="ms-auto flex items-center gap-3 font-sans">
          <button
            type="button"
            aria-pressed={panel}
            onClick={() => setPanel((open) => !open)}
            className="rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            Perf
          </button>
          <Link
            to="/system"
            className="rounded-sm outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          >
            System
          </Link>
          <button
            type="button"
            aria-label="Turn off Machinery lens"
            title="Turn off (⌘⇧.)"
            onClick={onClose}
            className="rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <XIcon aria-hidden className="size-3" />
          </button>
        </span>
      </section>
      {panel ? <PerfPanel onClose={() => setPanel(false)} /> : null}
    </>
  );
}
