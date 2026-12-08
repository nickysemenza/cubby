import { CheckIcon } from "@phosphor-icons/react/dist/csr/Check";
import { ClockIcon } from "@phosphor-icons/react/dist/csr/Clock";
import { HandIcon } from "@phosphor-icons/react/dist/csr/Hand";
import { WarningIcon } from "@phosphor-icons/react/dist/csr/Warning";
import type { Icon } from "@phosphor-icons/react/lib";
import { cn } from "cn";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { formatCount } from "~/lib/number-format";
import { RunningPulse } from "~/ui/machinery/running-pulse";

export type SwimlaneStatus = "running" | "needs" | "failed" | "queued" | "done";

export type SwimlaneNode = {
  key: string;
  status: SwimlaneStatus;
  label: string;
  /** Items this node stands for; shown as a mono figure when above one. */
  count?: number;
  /** A short trailing fact: a reason, an age, a next start. */
  meta?: string;
  /** An unconfirmed machinery proposal: a dashed proposal hairline and a spoken "Suggested". */
  proposal?: boolean;
};

export type SwimlaneLane = {
  key: string;
  label: string;
  sublabel?: string;
  nodes: SwimlaneNode[];
};

const STATUS_ORDER: Record<SwimlaneStatus, number> = {
  running: 0,
  needs: 1,
  failed: 2,
  queued: 3,
  done: 4,
};

/** Every status but running (a still ocean dot) has its own icon shape. */
const GLYPH: Record<Exclude<SwimlaneStatus, "running">, Icon> = {
  needs: HandIcon,
  failed: WarningIcon,
  queued: ClockIcon,
  done: CheckIcon,
};

const STATUS_LABEL: Record<SwimlaneStatus, string> = {
  running: "Running",
  needs: "Needs you",
  failed: "Stuck",
  queued: "Queued",
  done: "Done",
};

const NODE_TONE: Record<SwimlaneStatus, string> = {
  running: "border-running/40 bg-running-surface text-foreground-strong",
  needs: "border-signal-ink/20 bg-signal text-signal-ink",
  failed: "border-destructive/30 bg-destructive-surface text-foreground-strong",
  queued: "border-border bg-well text-foreground-secondary",
  done: "border-positive/25 bg-positive-surface text-foreground-secondary",
};

const GLYPH_TONE: Record<SwimlaneStatus, string> = {
  running: "text-running",
  // Needs-you is citron everywhere; its ink reads on paper and on the chip.
  needs: "text-signal-ink",
  failed: "text-destructive",
  queued: "text-muted-foreground",
  done: "text-positive",
};

/** Lanes with live work lead; idle lanes sink. */
function laneRank(lane: SwimlaneLane) {
  return Math.min(...lane.nodes.map((node) => STATUS_ORDER[node.status]), 9);
}

const VISIBLE_NODES = 5;

function StatusGlyph({ status }: { status: SwimlaneStatus }) {
  if (status === "running") {
    return (
      <span
        aria-hidden="true"
        className="inline-flex w-3 shrink-0 items-center justify-center"
      >
        <RunningPulse />
      </span>
    );
  }
  const Glyph = GLYPH[status];
  return (
    <Glyph
      aria-hidden="true"
      weight="bold"
      className={cn("size-3 shrink-0", GLYPH_TONE[status])}
    />
  );
}

/** Focus the detail's first heading (or the detail itself) once it renders. */
function focusDetail(container: HTMLElement) {
  const heading = container.querySelector<HTMLElement>(
    "h1, h2, h3, h4, h5, h6",
  );
  const target = heading ?? container;
  if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
  target.focus();
}

export function SwimlaneLegend() {
  return (
    <ul
      aria-label="Status key"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-muted-foreground"
    >
      {(["running", "needs", "failed", "queued", "done"] as const).map(
        (status) => (
          <li key={status} className="inline-flex items-center gap-1">
            <StatusGlyph status={status} />
            {STATUS_LABEL[status]}
          </li>
        ),
      )}
    </ul>
  );
}

/**
 * Live agent swimlanes: one horizontal lane per worker, its nodes ordered
 * running → needs you → stuck → queued → done. A lane shows five nodes and
 * folds the rest into per-status `+N` chips that open the lane; an open lane
 * offers "Show fewer" to fold it again.
 * Choosing a node opens its detail under the board; the feature supplies
 * that detail, including any proposal approval card.
 */
export function AgentSwimlaneBoard({
  lanes,
  selected,
  onSelect,
  renderDetail,
  empty,
}: {
  lanes: readonly SwimlaneLane[];
  selected: { lane: string; node: string } | null;
  onSelect: (selection: { lane: string; node: string } | null) => void;
  renderDetail: (lane: SwimlaneLane, node: SwimlaneNode) => ReactNode;
  empty: ReactNode;
}) {
  const [openLanes, setOpenLanes] = useState<ReadonlySet<string>>(new Set());
  const detailRef = useRef<HTMLDivElement>(null);
  // Set only by a chip click, so a selection restored from the URL or a
  // background refetch never steals focus.
  const focusPending = useRef(false);
  const selectedKey = selected
    ? `${selected.lane}\u0000${selected.node}`
    : null;
  useEffect(() => {
    if (!focusPending.current || selectedKey === null) return;
    focusPending.current = false;
    if (detailRef.current) focusDetail(detailRef.current);
  }, [selectedKey]);
  const ordered = [...lanes]
    .filter((lane) => lane.nodes.length > 0)
    .sort((a, b) => laneRank(a) - laneRank(b));
  if (ordered.length === 0) return <>{empty}</>;
  const selectedLane = ordered.find((lane) => lane.key === selected?.lane);
  const selectedNode = selectedLane?.nodes.find(
    (node) => node.key === selected?.node,
  );
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <ul aria-label="Agent swimlanes" className="flex min-w-0 flex-col">
        {ordered.map((lane) => {
          const nodes = [...lane.nodes].sort(
            (a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status],
          );
          const open = openLanes.has(lane.key);
          const foldable = nodes.length > VISIBLE_NODES;
          const shown = open ? nodes : nodes.slice(0, VISIBLE_NODES);
          const hidden = open ? [] : nodes.slice(VISIBLE_NODES);
          const overflow = new Map<SwimlaneStatus, number>();
          for (const node of hidden)
            overflow.set(node.status, (overflow.get(node.status) ?? 0) + 1);
          return (
            <li
              key={lane.key}
              className="grid min-w-0 grid-cols-1 gap-x-3 gap-y-1.5 border-b border-hairline-soft py-2 last:border-b-0 md:grid-cols-[11rem_minmax(0,1fr)]"
            >
              <div className="min-w-0">
                <div className="truncate text-sm font-semibold text-foreground-strong">
                  {lane.label}
                </div>
                {lane.sublabel ? (
                  <div className="truncate text-2xs text-muted-foreground">
                    {lane.sublabel}
                  </div>
                ) : null}
              </div>
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                {shown.map((node) => {
                  const isSelected =
                    selected?.lane === lane.key && selected.node === node.key;
                  const chip = (
                    <button
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() => {
                        focusPending.current = !isSelected;
                        onSelect(
                          isSelected
                            ? null
                            : { lane: lane.key, node: node.key },
                        );
                      }}
                      className={cn(
                        // Focus draws an outline outside the chip, so it never
                        // replaces the selected ring.
                        "inline-flex h-7 max-w-64 min-w-0 items-center gap-1.5 rounded-full border px-2.5 text-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-md:h-9",
                        node.proposal
                          ? "border-dashed border-proposal-border bg-proposal-surface text-foreground-strong"
                          : NODE_TONE[node.status],
                        isSelected && "ring-2 ring-foreground-strong",
                      )}
                    >
                      <StatusGlyph status={node.status} />
                      <span className="sr-only">
                        {node.proposal ? "Suggested, " : null}
                        {STATUS_LABEL[node.status]}:
                      </span>
                      <span className="min-w-0 truncate">{node.label}</span>
                      {node.count && node.count > 1 ? (
                        <span className="shrink-0 font-mono font-normal tabular-nums">
                          {formatCount(node.count)}
                        </span>
                      ) : null}
                      {node.meta ? (
                        <span className="max-w-28 min-w-0 shrink truncate text-2xs opacity-75">
                          {node.meta}
                        </span>
                      ) : null}
                    </button>
                  );
                  return (
                    <span key={node.key} className="inline-flex min-w-0">
                      {chip}
                    </span>
                  );
                })}
                {[...overflow].map(([status, count]) => (
                  <button
                    key={status}
                    type="button"
                    onClick={() =>
                      setOpenLanes((previous) =>
                        new Set(previous).add(lane.key),
                      )
                    }
                    aria-label={`Show ${formatCount(count)} more ${STATUS_LABEL[status].toLowerCase()} in ${lane.label}`}
                    className="inline-flex h-7 items-center gap-1 rounded-full border border-border px-2 text-xs text-muted-foreground tabular-nums hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-md:h-9"
                  >
                    <StatusGlyph status={status} />+{formatCount(count)}
                  </button>
                ))}
                {open && foldable ? (
                  <button
                    type="button"
                    onClick={() =>
                      setOpenLanes((previous) => {
                        const next = new Set(previous);
                        next.delete(lane.key);
                        return next;
                      })
                    }
                    aria-label={`Show fewer in ${lane.label}`}
                    className="inline-flex h-7 items-center rounded-full px-2 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-md:h-9"
                  >
                    Show fewer
                  </button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
      {selectedLane && selectedNode ? (
        <div
          ref={detailRef}
          data-slot="swimlane-detail"
          className="min-w-0 outline-none"
        >
          {renderDetail(selectedLane, selectedNode)}
        </div>
      ) : null}
    </div>
  );
}
