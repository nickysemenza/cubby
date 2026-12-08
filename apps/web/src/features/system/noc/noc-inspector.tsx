import { ArrowRightIcon } from "@phosphor-icons/react/dist/csr/ArrowRight";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import type { ReactNode } from "react";

import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { formatCount } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Facts } from "~/ui/domain/facts";
import { StateBadge } from "~/ui/domain/state-badge";
import { Button } from "~/ui/primitives/button";
import { Kbd } from "~/ui/primitives/kbd";
import { countedProgress, ProgressMeter } from "~/ui/primitives/progress-meter";

import { ScheduledJobsTable } from "../scheduled-jobs";
import { funnelPillText } from "./noc-edge";
import {
  funnelShares,
  meterLabel,
  meterProgress,
  type NocDrawnEdge,
  type NocEdge,
  type NocNode,
  VERDICT_STATE,
} from "./noc-model";

const MONO = "font-mono tabular-nums";

const TONE_CLASS = {
  default: "",
  ok: "text-positive",
  warn: "text-warning",
  err: "text-destructive",
} as const;

function InspectorSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-1.5 border-t border-border px-3 py-2.5 first:border-t-0">
      <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

export function NocNodeInspector({
  node,
  isolated,
  onToggleIsolate,
}: {
  node: NocNode;
  isolated: boolean;
  onToggleIsolate: () => void;
}) {
  const now = useDisplayNow();
  const progress = meterProgress(node.meter);
  const state = VERDICT_STATE[node.verdict];
  return (
    <div data-noc-inspector="node" className="flex flex-col">
      <header className="flex flex-col gap-1.5 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <h3 className="min-w-0 flex-1 truncate text-lg font-semibold">
            {node.title}
          </h3>
          <StateBadge option={state.option} phase={state.phase} />
        </div>
        <p className="text-sm text-muted-foreground">{node.subtitle}</p>
        <p className="flex items-baseline gap-2">
          <span className={cn(MONO, "text-xl font-semibold")}>
            {node.primaryMetric}
          </span>
          <span className="text-xs text-muted-foreground">
            {node.deltaLabel}
          </span>
        </p>
        <div className="flex flex-wrap gap-1.5 pt-0.5">
          <Button
            type="button"
            size="sm"
            variant={isolated ? "default" : "outline"}
            aria-pressed={isolated}
            onClick={onToggleIsolate}
          >
            Isolate lineage <Kbd>I</Kbd>
          </Button>
          <Button
            size="sm"
            variant="outline"
            nativeButton={false}
            render={<Link to={node.drillLink} />}
          >
            Open detail view
            <ArrowRightIcon aria-hidden className="size-3.5" />
          </Button>
        </div>
      </header>
      {node.facts.length ? (
        <InspectorSection title="Facts">
          <Facts
            layout="list"
            facts={node.facts.map((fact) => ({
              label: fact.label,
              value: fact.value,
              className: MONO,
            }))}
          />
        </InspectorSection>
      ) : null}
      {progress ? (
        <InspectorSection title="Flow">
          <ProgressMeter value={progress} label={meterLabel(node.meter)} />
        </InspectorSection>
      ) : null}
      <InspectorSection title="Quality">
        {node.completenessPct === null ? (
          <p className="text-sm text-muted-foreground">{node.qualityMetric}</p>
        ) : (
          <ProgressMeter
            value={countedProgress({
              done: Math.round(node.completenessPct),
              total: 100,
              unit: "%",
            })}
            label={node.qualityMetric}
          />
        )}
      </InspectorSection>
      {node.breakdown.length ? (
        <InspectorSection title="Breakdown">
          <StaticTable
            rows={node.breakdown}
            rowKey={(row) => row.label}
            hideHeader
            columns={[
              {
                id: "label",
                header: "Item",
                rowHeader: true,
                cell: (row) => row.label,
              },
              {
                id: "value",
                header: "Value",
                headClassName: "text-right",
                cellClassName: `${MONO} text-right`,
                cell: (row) => (
                  <span className={TONE_CLASS[row.tone ?? "default"]}>
                    {row.value}
                  </span>
                ),
              },
            ]}
          />
        </InspectorSection>
      ) : null}
      {node.scheduledJobs ? (
        <InspectorSection title="Scheduled jobs">
          <div className="overflow-x-auto">
            <ScheduledJobsTable data={node.scheduledJobs} now={now} />
          </div>
        </InspectorSection>
      ) : null}
    </div>
  );
}

export function NocEdgeInspector({
  edge,
  titleOf,
  onInspectMember,
}: {
  edge: NocDrawnEdge | NocEdge;
  titleOf: (id: string) => string;
  onInspectMember: (id: string) => void;
}) {
  const members = "members" in edge ? edge.members : [edge];
  const merged = members.length > 1 || edge.id.startsWith("merged:");
  const funnel = edge.funnel;
  const shares = funnel ? funnelShares(funnel) : null;
  const dropReasons = merged
    ? []
    : members.flatMap((member) => member.dropReasons);
  const proofClass = merged ? null : (members[0]?.proofClass ?? null);
  return (
    <div data-noc-inspector="edge" className="flex flex-col">
      <header className="flex flex-col gap-1 px-3 py-2.5">
        <h3 className="flex min-w-0 items-center gap-1.5 text-base font-semibold">
          <span className="truncate">{titleOf(edge.source)}</span>
          <ArrowRightIcon
            aria-label="to"
            className="size-3.5 shrink-0 text-muted-foreground"
          />
          <span className="truncate">{titleOf(edge.target)}</span>
        </h3>
        <p className={cn(MONO, "text-sm text-muted-foreground")}>
          {funnelPillText({ ...edge, members })}
        </p>
      </header>
      <InspectorSection title="Flow">
        <Facts
          layout="list"
          facts={[
            {
              label: "Volume",
              value: formatCount(edge.volume),
              className: MONO,
            },
            { label: "Label", value: edge.label },
            {
              label: "Proof class",
              value: proofClass ?? "—",
              hide: merged,
            },
            { label: "Moving now", value: edge.active ? "Yes" : "No" },
          ]}
        />
      </InspectorSection>
      {funnel && shares ? (
        <InspectorSection title="Split funnel">
          <StaticTable
            rows={[
              {
                id: "kept",
                label: "Kept",
                count: funnel.kept,
                share: shares.kept,
              },
              {
                id: "disregarded",
                label: "Disregarded",
                count: funnel.disregarded,
                share: shares.drop,
              },
              {
                id: "failed",
                label: "Failed",
                count: funnel.failed,
                share: shares.failed,
              },
            ]}
            rowKey={(row) => row.id}
            columns={[
              {
                id: "label",
                header: "Outcome",
                rowHeader: true,
                cell: (row) => row.label,
              },
              {
                id: "count",
                header: "Count",
                headClassName: "text-right",
                cellClassName: `${MONO} text-right`,
                cell: (row) => formatCount(row.count),
              },
              {
                id: "share",
                header: "Share",
                headClassName: "text-right",
                cellClassName: `${MONO} text-right text-muted-foreground`,
                cell: (row) => `${row.share}%`,
              },
            ]}
          />
        </InspectorSection>
      ) : null}
      {merged ? (
        <InspectorSection title="Merged flows">
          <StaticTable
            rows={members}
            rowKey={(row) => row.id}
            columns={[
              {
                id: "flow",
                header: "Flow",
                rowHeader: true,
                cell: (row) => (
                  <button
                    type="button"
                    className="cursor-pointer text-left text-link hover:underline"
                    onClick={() => onInspectMember(row.id)}
                  >
                    {titleOf(row.source)} → {titleOf(row.target)}
                  </button>
                ),
              },
              {
                id: "volume",
                header: "Volume",
                headClassName: "text-right",
                cellClassName: `${MONO} text-right`,
                cell: (row) => formatCount(row.volume),
              },
            ]}
          />
        </InspectorSection>
      ) : (
        <InspectorSection title="Drop reasons">
          <StaticTable
            rows={dropReasons}
            rowKey={(row) => row.reason}
            emptyMessage="Nothing dropped on this flow."
            columns={[
              {
                id: "reason",
                header: "Reason",
                rowHeader: true,
                cell: (row) => (
                  <Link to={row.link} className="text-link hover:underline">
                    {row.reason}
                  </Link>
                ),
              },
              {
                id: "count",
                header: "Count",
                headClassName: "text-right",
                cellClassName: `${MONO} text-right`,
                cell: (row) => formatCount(row.count),
              },
            ]}
          />
        </InspectorSection>
      )}
    </div>
  );
}
