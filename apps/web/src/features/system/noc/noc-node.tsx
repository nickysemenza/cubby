import { WAYFINDING_DOMAINS } from "@cubby/schemas/entity-definitions/definition";
import { CaretDownIcon } from "@phosphor-icons/react/dist/csr/CaretDown";
import { CaretRightIcon } from "@phosphor-icons/react/dist/csr/CaretRight";
import { WarningIcon } from "@phosphor-icons/react/dist/csr/Warning";
import { Handle, type Node, type NodeProps, Position } from "@xyflow/react";
import { cn } from "cn";
import { memo } from "react";

import { useFlowZoomTier } from "~/entity/relationships/flow/flow-studio-shell";
import { countedProgress, ProgressMeter } from "~/ui/feedback/progress-meter";
import { domainChipClass } from "~/ui/navigation/domain-wayfinding";
import { StageGlyph, StateBadge } from "~/ui/records/state-badge";

import {
  meterLabel,
  meterProgress,
  NOC_HANDLE_Y,
  NOC_NODE_WIDTH,
  NOC_STAGE_HEADER,
  NOC_SUMMARY_HANDLE_Y,
  type NocFrame,
  type NocLens,
  type NocNode,
  type NocVerdict,
  VERDICT_STATE,
} from "./noc-model";

/** `full` stays in contrast, `dim` recedes (healthy in Health), `faint` is outside isolation or spotlight. */
export type NocEmphasis = "full" | "dim" | "faint";

const EMPHASIS_CLASS = {
  full: "opacity-100",
  dim: "opacity-40",
  faint: "opacity-20",
} as const satisfies Record<NocEmphasis, string>;

function accentClass(domain: NocNode["domain"]): string {
  const wayfinding = WAYFINDING_DOMAINS.find((item) => item === domain);
  return wayfinding ? domainChipClass(wayfinding) : "bg-muted-foreground";
}

export type NocCardFlowNode = Node<
  {
    node: NocNode;
    lens: NocLens;
    emphasis: NocEmphasis;
    spotlit: boolean;
    isolated: boolean;
  },
  "nocCard"
>;

export type NocStageFlowNode = Node<
  {
    frame: NocFrame;
    worst: NocVerdict;
    emphasis: NocEmphasis;
    onToggle: () => void;
  },
  "nocStage"
>;

const HANDLE_CLASS = "!size-1.5 !min-h-0 !min-w-0 !border-0 !bg-transparent";

/** The verdict's stage glyph; stalled work keeps the stalled warning mark. */
function VerdictDot({ verdict }: { verdict: NocVerdict }) {
  return verdict === "stalled" ? (
    <WarningIcon aria-hidden weight="bold" className="size-3 text-stalled" />
  ) : (
    <StageGlyph stage={VERDICT_STATE[verdict].option.stage} />
  );
}

function Chips({ tags }: { tags: readonly string[] }) {
  if (!tags.length) return null;
  return (
    <ul className="flex min-w-0 flex-wrap gap-1" aria-label="Conditions">
      {tags.slice(0, 2).map((tag) => (
        <li
          key={tag}
          className="max-w-full truncate rounded-[4px] border border-border px-1 text-xs leading-4 text-muted-foreground"
        >
          {tag.replaceAll("_", " ")}
        </li>
      ))}
    </ul>
  );
}

const NocCardNode = memo(function NocCardNode({
  data,
  selected,
}: NodeProps<NocCardFlowNode>) {
  const { node, lens, emphasis, spotlit, isolated } = data;
  const tier = useFlowZoomTier();
  const quality = lens === "quality";
  const primary = quality ? node.qualityMetric : node.primaryMetric;
  const tags =
    lens === "health"
      ? node.healthTags.filter((tag) => tag !== "healthy")
      : quality
        ? node.qualityTags
        : node.tags;
  const progress = meterProgress(node.meter);

  return (
    <div
      data-noc-node={node.id}
      data-verdict={node.verdict}
      data-emphasis={emphasis}
      className={cn(
        "overflow-hidden rounded-md border bg-card text-left transition-opacity duration-150 motion-reduce:transition-none",
        EMPHASIS_CLASS[emphasis],
        selected
          ? "border-primary ring-1 ring-primary"
          : spotlit || isolated
            ? "border-primary/60"
            : "border-border",
      )}
      style={{ width: NOC_NODE_WIDTH }}
    >
      <Handle
        type="target"
        position={Position.Left}
        isConnectable={false}
        className={HANDLE_CLASS}
        style={{ top: NOC_HANDLE_Y }}
      />
      <div aria-hidden className={cn("h-[3px]", accentClass(node.domain))} />
      <div className="flex flex-col gap-1.5 px-2.5 pt-1.5 pb-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <VerdictDot verdict={node.verdict} />
          <span className="min-w-0 flex-1 truncate text-base font-semibold">
            {node.title}
          </span>
        </div>
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="truncate font-mono text-lg font-semibold tabular-nums">
            {primary}
          </span>
          {tier === "macro" ? null : (
            <span className="min-w-0 truncate text-xs text-muted-foreground">
              {quality ? "" : node.deltaLabel}
            </span>
          )}
        </div>
        {tier === "macro" ? null : (
          <>
            <div className="flex min-w-0 items-center gap-2">
              {/* StateBadge's grid root shrinks to zero in a flex row, so the
                  label overflowed into the subtitle; this box keeps its width. */}
              <span className="shrink-0">
                <StateBadge
                  option={VERDICT_STATE[node.verdict].option}
                  phase={VERDICT_STATE[node.verdict].phase}
                />
              </span>
              <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                {node.subtitle}
              </span>
            </div>
            {quality ? (
              node.completenessPct === null ? null : (
                <ProgressMeter
                  label={null}
                  value={countedProgress({
                    done: Math.round(node.completenessPct),
                    total: 100,
                    unit: "%",
                  })}
                />
              )
            ) : progress ? (
              <ProgressMeter
                label={null}
                note={meterLabel(node.meter)}
                value={progress}
              />
            ) : null}
            <Chips tags={tags} />
          </>
        )}
        {tier === "detail" && node.facts.length ? (
          <dl className="grid grid-cols-2 gap-x-3 gap-y-0.5 border-t border-border pt-1.5">
            {node.facts.slice(0, 4).map((fact) => (
              <div key={fact.label} className="min-w-0">
                <dt className="truncate text-xs text-muted-foreground">
                  {fact.label}
                </dt>
                <dd className="truncate font-mono text-xs tabular-nums">
                  {fact.value}
                </dd>
              </div>
            ))}
          </dl>
        ) : null}
      </div>
      <Handle
        type="source"
        position={Position.Right}
        isConnectable={false}
        className={HANDLE_CLASS}
        style={{ top: NOC_HANDLE_Y }}
      />
    </div>
  );
});

const NocStageNode = memo(function NocStageNode({
  data,
}: NodeProps<NocStageFlowNode>) {
  const { frame, worst, emphasis, onToggle } = data;
  const Caret = frame.collapsed ? CaretRightIcon : CaretDownIcon;
  return (
    <div
      data-noc-stage={frame.stage.id}
      data-collapsed={frame.collapsed}
      className={cn(
        "relative h-full rounded-lg border border-dashed border-border bg-muted/30 transition-opacity duration-150 motion-reduce:transition-none",
        EMPHASIS_CLASS[emphasis],
      )}
      style={{ width: frame.width, height: frame.height }}
    >
      <div
        className="flex items-center gap-1.5 px-2"
        style={{ height: NOC_STAGE_HEADER }}
      >
        <button
          type="button"
          aria-expanded={!frame.collapsed}
          aria-label={`${frame.collapsed ? "Expand" : "Collapse"} ${frame.stage.title}`}
          onClick={(event) => {
            event.stopPropagation();
            onToggle();
          }}
          className="nodrag nopan inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-[4px] text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary"
        >
          <Caret aria-hidden className="size-3.5" />
        </button>
        <span className="font-mono text-xs text-muted-foreground tabular-nums">
          {frame.index + 1}
        </span>
        <span className="min-w-0 flex-1 truncate text-sm font-semibold">
          {frame.stage.title}
        </span>
        <span className="font-mono text-xs text-muted-foreground tabular-nums">
          {frame.nodes.length}
        </span>
      </div>
      {frame.collapsed ? (
        <>
          <Handle
            type="target"
            position={Position.Left}
            isConnectable={false}
            className={HANDLE_CLASS}
            style={{ top: NOC_SUMMARY_HANDLE_Y }}
          />
          <div className="mx-3 flex h-8 items-center gap-1.5 rounded-full border border-border bg-card px-2.5 text-xs">
            <VerdictDot verdict={worst} />
            <span className="min-w-0 flex-1 truncate">
              {frame.nodes.length} collapsed
            </span>
            <span className="text-muted-foreground">
              {VERDICT_STATE[worst].option.label}
            </span>
          </div>
          <Handle
            type="source"
            position={Position.Right}
            isConnectable={false}
            className={HANDLE_CLASS}
            style={{ top: NOC_SUMMARY_HANDLE_Y }}
          />
        </>
      ) : null}
    </div>
  );
});

export const NOC_NODE_TYPES = {
  nocCard: NocCardNode,
  nocStage: NocStageNode,
};
