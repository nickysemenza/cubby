import type { Entity } from "@cubby/schemas/entity";
import { preferredImageUrl } from "@cubby/schemas/image-summary";
import { countLabel } from "@cubby/shared/pluralize";
import { ArrowsOutSimpleIcon } from "@phosphor-icons/react/dist/csr/ArrowsOutSimple";
import { ArrowSquareOutIcon } from "@phosphor-icons/react/dist/csr/ArrowSquareOut";
import { CaretDownIcon } from "@phosphor-icons/react/dist/csr/CaretDown";
import { CaretRightIcon } from "@phosphor-icons/react/dist/csr/CaretRight";
import { ClockIcon } from "@phosphor-icons/react/dist/csr/Clock";
import { CrosshairIcon } from "@phosphor-icons/react/dist/csr/Crosshair";
import { EyeIcon } from "@phosphor-icons/react/dist/csr/Eye";
import { EyeSlashIcon } from "@phosphor-icons/react/dist/csr/EyeSlash";
import { PathIcon } from "@phosphor-icons/react/dist/csr/Path";
import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import { PushPinIcon } from "@phosphor-icons/react/dist/csr/PushPin";
import { PushPinSlashIcon } from "@phosphor-icons/react/dist/csr/PushPinSlash";
import { WarningIcon } from "@phosphor-icons/react/dist/csr/Warning";
import { WarningCircleIcon } from "@phosphor-icons/react/dist/csr/WarningCircle";
import {
  Handle,
  type Node,
  type NodeProps,
  NodeToolbar,
  Position,
} from "@xyflow/react";
import { cn } from "cn";
import { type CSSProperties, memo } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  entities,
  EntityIcon,
  entityLabel,
  isBrowserRoutedEntity,
} from "~/entity/entities";
import type { EntityColor } from "~/entity/types";
import { formatCompactRelative } from "~/lib/date-format";
import { formatCurrency } from "~/lib/number-format";
import { MeterBar } from "~/ui/data-ink/meter-bar";
import { Image } from "~/ui/domain/image";
import { Badge } from "~/ui/primitives/badge";
import { Spinner } from "~/ui/primitives/spinner";

import { useFlowZoomTier } from "./flow-studio-shell";
import {
  type GraphCanvasInteractionState,
  useGraphCanvasActions,
  useGraphCanvasInteraction,
} from "./graph-flow-context";
import type {
  GraphBranchNodeViewModel,
  GraphCanvasActions,
  GraphGroupNodeViewModel,
  GraphNodeViewModel,
  GraphPrecomputedFact,
} from "./graph-flow-types";

type FlowData<T> = { [K in keyof T]: T[K] };

type GraphRecordFlowNode = Node<FlowData<GraphNodeViewModel>, "record">;
type GraphBranchFlowNode = Node<FlowData<GraphBranchNodeViewModel>, "branch">;
type GraphGroupFlowNode = Node<FlowData<GraphGroupNodeViewModel>, "group">;
export type GraphCanvasFlowNode =
  | GraphRecordFlowNode
  | GraphBranchFlowNode
  | GraphGroupFlowNode;

const HANDLE_POSITIONS: readonly Position[] = [
  Position.Top,
  Position.Right,
  Position.Bottom,
  Position.Left,
];

const DEFAULT_ENTITY_COLOR: EntityColor = {
  accent: "var(--slate)",
  bg: "bg-slate/15",
  text: "text-slate",
  border: "border-l-slate",
};

function entityColorFor(entityKind: Entity | undefined): EntityColor {
  if (!entityKind || !isBrowserRoutedEntity(entityKind)) {
    return DEFAULT_ENTITY_COLOR;
  }
  return entities[entityKind].color;
}

function computeRecencyOpacity(
  recencyMs: number | undefined,
  range: { min: number; max: number },
): number {
  if (recencyMs === undefined) return 0.48;
  const span = range.max - range.min;
  if (span <= 0) return 1;
  const normalized = Math.min(1, Math.max(0, (recencyMs - range.min) / span));
  return 0.45 + normalized * 0.55;
}

function GraphNodeHandles({
  active,
  accent,
  connectable = true,
}: {
  active: boolean;
  accent: string;
  connectable?: boolean;
}) {
  return (
    <>
      {HANDLE_POSITIONS.map((position) => (
        <Handle
          key={`target-${position}`}
          id={`target-${position}`}
          type="target"
          position={position}
          isConnectable={connectable}
          className={cn(
            "!size-2.5 !border-0 !bg-transparent !opacity-0",
            !connectable && "!pointer-events-none",
          )}
        />
      ))}
      {HANDLE_POSITIONS.map((position) => (
        <Handle
          key={`source-${position}`}
          id={`source-${position}`}
          type="source"
          position={position}
          isConnectable={connectable}
          style={
            active
              ? {
                  borderColor: accent,
                  backgroundColor: "var(--card)",
                }
              : undefined
          }
          className={cn(
            "!size-2 !rounded-full !border-[1.5px] !transition-[opacity,transform,border-color,background-color] !duration-150",
            connectable ? "!cursor-crosshair" : "!pointer-events-none",
            active
              ? "!scale-110 !opacity-100"
              : "!border-border/80 !bg-card !opacity-40",
          )}
        />
      ))}
    </>
  );
}

function RecordToolbar({
  data,
  selected,
  actions,
  interaction,
}: {
  data: FlowData<GraphNodeViewModel>;
  selected: boolean;
  actions: GraphCanvasActions;
  interaction: GraphCanvasInteractionState;
}) {
  const { record } = data;
  const canExpand = !data.isExpanded || data.hiddenConnections > 0;
  const isIsolated = interaction.isolatedNodeId === data.key;
  const isPathOrigin = interaction.pathStartKey === data.key;

  const toolbarButtonClass =
    "inline-flex items-center gap-1 rounded-md px-2 py-1 text-2xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 cursor-pointer";

  return (
    <NodeToolbar
      isVisible={selected}
      position={Position.Top}
      offset={8}
      className="nodrag nopan flex items-center gap-0.5 rounded-lg border border-border bg-popover/95 p-1 shadow-md backdrop-blur-sm"
    >
      {canExpand ? (
        <button
          type="button"
          className={toolbarButtonClass}
          disabled={data.isBusy}
          aria-busy={data.isBusy}
          aria-label={
            data.hiddenConnections > 0
              ? `Expand ${countLabel(data.hiddenConnections, "connection")} for ${record.label}`
              : `Expand ${record.label}`
          }
          onClick={(event) => {
            event.stopPropagation();
            actions.onExpandNode(record);
          }}
        >
          {data.isBusy ? (
            <Spinner size="sm" />
          ) : (
            <ArrowsOutSimpleIcon className="size-3.5 shrink-0" aria-hidden />
          )}
          <span>
            {data.hiddenConnections > 0
              ? `Expand +${data.hiddenConnections}`
              : "Expand"}
          </span>
        </button>
      ) : null}

      <button
        type="button"
        className={cn(
          toolbarButtonClass,
          isIsolated && "bg-primary/15 text-primary hover:bg-primary/20",
        )}
        aria-pressed={isIsolated}
        aria-label={
          isIsolated
            ? `Unisolate ${record.label}`
            : `Isolate ${record.label} neighborhood`
        }
        onClick={(event) => {
          event.stopPropagation();
          actions.onIsolateNode(isIsolated ? undefined : data.key);
        }}
      >
        {isIsolated ? (
          <EyeSlashIcon className="size-3.5 shrink-0" aria-hidden />
        ) : (
          <EyeIcon className="size-3.5 shrink-0" aria-hidden />
        )}
        <span>{isIsolated ? "Unisolate" : "Isolate"}</span>
      </button>

      <button
        type="button"
        className={cn(
          toolbarButtonClass,
          isPathOrigin && "bg-primary/15 text-primary hover:bg-primary/20",
        )}
        aria-pressed={isPathOrigin}
        aria-label={`Find path from ${record.label}`}
        onClick={(event) => {
          event.stopPropagation();
          actions.onStartPathFrom(data.key);
        }}
      >
        <PathIcon className="size-3.5 shrink-0" aria-hidden />
        <span>Path</span>
      </button>

      <button
        type="button"
        className={cn(
          toolbarButtonClass,
          data.isPinned && "bg-muted text-foreground",
        )}
        aria-pressed={data.isPinned}
        aria-label={
          data.isPinned ? `Unpin ${record.label}` : `Pin ${record.label}`
        }
        onClick={(event) => {
          event.stopPropagation();
          actions.onTogglePinNode(data.key);
        }}
      >
        {data.isPinned ? (
          <PushPinSlashIcon className="size-3.5 shrink-0" aria-hidden />
        ) : (
          <PushPinIcon className="size-3.5 shrink-0" aria-hidden />
        )}
        <span>{data.isPinned ? "Unpin" : "Pin"}</span>
      </button>

      <button
        type="button"
        className={toolbarButtonClass}
        aria-label={`Focus graph on ${record.label}`}
        onClick={(event) => {
          event.stopPropagation();
          actions.onReRoot(record);
        }}
      >
        <CrosshairIcon className="size-3.5 shrink-0" aria-hidden />
        <span>Focus</span>
      </button>

      {data.href ? (
        <a
          href={data.href}
          className={toolbarButtonClass}
          aria-label={`Open ${record.label}`}
          onClick={(event) => event.stopPropagation()}
        >
          <ArrowSquareOutIcon className="size-3.5 shrink-0" aria-hidden />
          <span>Open</span>
        </a>
      ) : null}
    </NodeToolbar>
  );
}

function RecordLensOverlay({
  data,
  interaction,
  compact,
}: {
  data: FlowData<GraphNodeViewModel>;
  interaction: GraphCanvasInteractionState;
  compact: boolean;
}) {
  if (interaction.lens === "spend" && data.spendAmount !== undefined) {
    const ratio =
      interaction.maxSpend > 0
        ? Math.min(
            100,
            Math.max(4, (data.spendAmount / interaction.maxSpend) * 100),
          )
        : 0;
    return (
      <div className={cn("space-y-1", compact ? "mt-1.5" : "mt-2")}>
        <div className="flex items-center justify-between gap-2">
          <Badge
            variant="secondary"
            className="bg-primary/12 px-1.5 py-0.5 text-2xs font-semibold text-primary tabular-nums"
          >
            {formatCurrency(data.spendAmount)}
          </Badge>
          {!compact && interaction.maxSpend > 0 ? (
            <span className="text-2xs text-muted-foreground tabular-nums">
              {Math.round(ratio)}% of peak
            </span>
          ) : null}
        </div>
        <MeterBar
          value={ratio}
          max={100}
          size="xs"
          fillClassName="bg-primary transition-[width] duration-200"
        />
      </div>
    );
  }

  if (
    interaction.lens === "health" &&
    (data.healthStatus === "warning" || data.healthStatus === "critical")
  ) {
    const isCritical = data.healthStatus === "critical";
    return (
      <div className={cn("flex items-center", compact ? "mt-1.5" : "mt-2")}>
        <Badge
          variant={isCritical ? "destructive" : "warning"}
          className="gap-1 px-1.5 py-0.5 text-2xs"
        >
          {isCritical ? (
            <WarningCircleIcon className="size-3 shrink-0" aria-hidden />
          ) : (
            <WarningIcon className="size-3 shrink-0" aria-hidden />
          )}
          <span className="truncate">
            {data.healthLabel ?? (isCritical ? "Critical" : "Needs attention")}
          </span>
        </Badge>
      </div>
    );
  }

  if (interaction.lens === "recency" && data.recencyMs !== undefined) {
    return (
      <div className={cn("flex items-center", compact ? "mt-1.5" : "mt-2")}>
        <Badge
          variant="secondary"
          className="gap-1 px-1.5 py-0.5 text-2xs text-muted-foreground tabular-nums"
        >
          <ClockIcon className="size-3 shrink-0" aria-hidden />
          <span>{formatCompactRelative(data.recencyMs)}</span>
        </Badge>
      </div>
    );
  }

  return null;
}

function RecordFactsGrid({
  facts,
  limit,
}: {
  facts: readonly GraphPrecomputedFact[];
  limit: number;
}) {
  if (facts.length === 0) return null;
  const visibleFacts = facts.slice(0, limit);
  return (
    <dl className="nodrag nopan mt-2 grid grid-cols-2 gap-x-2.5 gap-y-1.5 border-t border-border/60 pt-2">
      {visibleFacts.map((fact) => (
        <div key={fact.label} className="min-w-0">
          <dt className="truncate text-2xs text-muted-foreground">
            {fact.label}
          </dt>
          <dd className="mt-0.5 truncate text-xs font-medium text-foreground tabular-nums">
            {fact.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function RecordExpandFooter({
  data,
  actions,
}: {
  data: FlowData<GraphNodeViewModel>;
  actions: GraphCanvasActions;
}) {
  const showExpand = data.hiddenConnections > 0 || !data.isExpanded;
  if (!showExpand) return null;

  const badgeLabel =
    data.hiddenConnections > 0 ? `+${data.hiddenConnections}` : "Expand";
  const accessibleLabel =
    data.hiddenConnections > 0
      ? `Expand ${countLabel(data.hiddenConnections, "more connection")} for ${data.record.label}`
      : `Expand connections for ${data.record.label}`;

  return (
    <div className="mt-auto flex items-center justify-end pt-2">
      <button
        type="button"
        disabled={data.isBusy}
        aria-busy={data.isBusy}
        aria-label={accessibleLabel}
        onClick={(event) => {
          event.stopPropagation();
          actions.onExpandNode(data.record);
        }}
        className="nodrag nopan inline-flex cursor-pointer items-center gap-1 rounded-full border border-border bg-muted/70 px-2 py-0.5 text-2xs font-medium text-foreground tabular-nums transition-colors hover:border-primary/50 hover:bg-primary/10 hover:text-primary disabled:pointer-events-none disabled:opacity-50"
      >
        {data.isBusy ? (
          <Spinner size="sm" />
        ) : (
          <PlusIcon className="size-3 shrink-0" aria-hidden />
        )}
        <span>{badgeLabel}</span>
      </button>
    </div>
  );
}

function MacroRecordCard({
  data,
  color,
}: {
  data: FlowData<GraphNodeViewModel>;
  color: EntityColor;
}) {
  const { record } = data;
  const degreeText =
    data.hiddenConnections > 0
      ? `+${data.hiddenConnections}`
      : data.totalConnections > 0
        ? String(data.totalConnections)
        : null;

  return (
    <div
      className="flex h-full w-full items-center gap-2.5 px-3 py-2"
      style={{
        backgroundColor: `color-mix(in oklab, ${color.accent} 10%, var(--card))`,
      }}
    >
      <span
        className={cn(
          "flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/50",
          color.bg,
        )}
      >
        <EntityIcon entity={record.entityKind} className="size-5" />
      </span>
      <span
        className="line-clamp-2 min-w-0 flex-1 text-sm leading-tight font-semibold text-foreground"
        title={record.label}
      >
        {record.label}
      </span>
      {degreeText ? (
        <Badge
          variant="outline"
          className="shrink-0 bg-card px-2 py-0.5 text-2xs font-semibold text-muted-foreground tabular-nums"
        >
          {degreeText}
        </Badge>
      ) : null}
    </div>
  );
}

const GraphRecordNode = memo(function GraphRecordNode({
  data,
  selected,
}: NodeProps<GraphRecordFlowNode>) {
  const actions = useGraphCanvasActions();
  const interaction = useGraphCanvasInteraction();
  const zoomTier = useFlowZoomTier();

  const { record } = data;
  const color = entityColorFor(record.entityKind);

  const isHovered = interaction.hoveredNodeId === data.key;
  const isPathOrigin = interaction.pathStartKey === data.key;
  const isPathTargetCandidate =
    interaction.pathStartKey !== undefined &&
    interaction.pathStartKey !== data.key;
  const isHighlighted =
    interaction.highlightedNodeIds.has(data.key) ||
    isHovered ||
    interaction.isolatedNodeId === data.key ||
    isPathOrigin;
  const isDimmed = interaction.dimOthers && !isHighlighted && !selected;

  const isHealthWarning =
    interaction.lens === "health" && data.healthStatus === "warning";
  const isHealthCritical =
    interaction.lens === "health" && data.healthStatus === "critical";

  const recencyOpacity =
    interaction.lens === "recency" && !isDimmed && !selected && !isHovered
      ? computeRecencyOpacity(data.recencyMs, interaction.recencyRange)
      : undefined;

  const cardStyle: CSSProperties | undefined =
    recencyOpacity !== undefined ? { opacity: recencyOpacity } : undefined;

  const depthPillText =
    data.isRoot || data.depth === 0 ? "Focus" : countLabel(data.depth, "link");

  const handleActive =
    isHovered || Boolean(selected) || interaction.pathStartKey !== undefined;

  return (
    <div
      className={cn(
        "relative flex h-full w-full flex-col overflow-hidden rounded-xl border bg-card text-foreground shadow-xs transition-[opacity,box-shadow,border-color] duration-150",
        selected && "border-primary shadow-sm ring-2 ring-primary/35",
        !selected && isPathOrigin && "border-primary ring-2 ring-primary/45",
        !selected &&
          !isPathOrigin &&
          isHealthCritical &&
          "border-destructive ring-2 ring-destructive/40",
        !selected &&
          !isPathOrigin &&
          !isHealthCritical &&
          isHealthWarning &&
          "border-warning ring-2 ring-warning/40",
        !selected &&
          !isPathOrigin &&
          !isHealthCritical &&
          !isHealthWarning &&
          (isHovered
            ? "border-primary/60 shadow-sm"
            : "border-border hover:border-border"),
        isPathTargetCandidate &&
          "cursor-crosshair hover:border-primary hover:ring-2 hover:ring-primary/35",
        isDimmed && "opacity-25",
      )}
      style={cardStyle}
      data-selected={selected}
      data-zoom-tier={zoomTier}
      onDoubleClick={(event) => {
        event.stopPropagation();
        actions.onExpandNode(record);
      }}
      onMouseEnter={() => actions.onHoverNode(data.key)}
      onMouseLeave={() => actions.onHoverNode(undefined)}
    >
      <RecordToolbar
        data={data}
        selected={Boolean(selected)}
        actions={actions}
        interaction={interaction}
      />

      <GraphNodeHandles active={handleActive} accent={color.accent} />

      <div
        className="h-1 w-full shrink-0"
        style={{ backgroundColor: color.accent }}
        aria-hidden
      />

      {zoomTier === "macro" ? (
        <MacroRecordCard data={data} color={color} />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col px-3 py-2.5">
          <div className="flex items-center gap-2">
            <span
              className={cn(
                "flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/50",
                color.bg,
              )}
            >
              <EntityIcon entity={record.entityKind} className="size-4" />
            </span>
            <span className="min-w-0 flex-1 truncate text-2xs font-medium text-muted-foreground">
              {entityLabel(record.entityKind)}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              {data.isPinned ? (
                <span
                  className="inline-flex size-5 items-center justify-center rounded-md bg-muted text-muted-foreground"
                  title="Pinned"
                  aria-label="Pinned"
                >
                  <PushPinIcon className="size-3" weight="fill" aria-hidden />
                </span>
              ) : null}
              <Badge
                variant="secondary"
                className={cn(
                  "px-1.5 py-0.5 text-2xs font-medium tabular-nums",
                  data.isRoot || data.depth === 0
                    ? cn(color.bg, color.text)
                    : "text-muted-foreground",
                )}
              >
                {depthPillText}
              </Badge>
            </div>
          </div>

          <div className="mt-2 flex items-start gap-2.5">
            {record.image ? (
              <Image
                src={preferredImageUrl(record.image)}
                alt=""
                displayWidth={40}
                preview={false}
                className="size-10 shrink-0 rounded-md border border-border/60 bg-muted/30 object-contain"
              />
            ) : null}
            <div className="min-w-0 flex-1">
              <div
                className="line-clamp-2 text-sm leading-snug font-semibold text-foreground"
                title={record.label}
              >
                {record.label}
              </div>
              <div className="mt-0.5 truncate text-2xs text-muted-foreground">
                {data.chip ?? (
                  <span className="nodrag">
                    <EntityRefLink
                      entity={record.entityKind}
                      id={record.entityId}
                      name={record.label}
                    />
                  </span>
                )}
              </div>
            </div>
          </div>

          <RecordLensOverlay
            data={data}
            interaction={interaction}
            compact={zoomTier === "standard"}
          />

          <RecordFactsGrid
            facts={data.facts}
            limit={zoomTier === "detail" ? 6 : 2}
          />

          <RecordExpandFooter data={data} actions={actions} />
        </div>
      )}
    </div>
  );
});

const GraphBranchNode = memo(function GraphBranchNode({
  data,
  selected,
}: NodeProps<GraphBranchFlowNode>) {
  const actions = useGraphCanvasActions();
  const interaction = useGraphCanvasInteraction();

  const { branch, visibleCount, isBusy } = data;
  const color = entityColorFor(branch.target);

  const isExpanded = visibleCount > 0;
  const hasMore = visibleCount > 0 && visibleCount < branch.totalCount;
  const isHovered = interaction.hoveredNodeId === data.key;
  const isHighlighted =
    interaction.highlightedNodeIds.has(data.key) || isHovered;
  const isDimmed = interaction.dimOthers && !isHighlighted && !selected;

  const countText = isExpanded
    ? `${visibleCount} of ${branch.totalCount}`
    : countLabel(branch.totalCount, "record");

  return (
    <div
      className={cn(
        "relative flex h-full w-full items-stretch rounded-xl border bg-card text-foreground transition-[opacity,border-color,box-shadow] duration-150",
        "shadow-[0_3px_0_-1px_var(--card),0_3px_0_0_var(--border),0_6px_0_-2px_var(--card),0_6px_0_0_var(--border)]",
        selected
          ? "border-primary ring-2 ring-primary/35"
          : isHovered
            ? "border-primary/60"
            : "border-border",
        isDimmed && "opacity-25",
      )}
      style={{
        backgroundColor: `color-mix(in oklab, ${color.accent} 6%, var(--card))`,
      }}
      data-selected={selected}
      onMouseEnter={() => actions.onHoverNode(data.key)}
      onMouseLeave={() => actions.onHoverNode(undefined)}
    >
      <GraphNodeHandles
        active={isHovered || Boolean(selected)}
        accent={color.accent}
        connectable={false}
      />

      <button
        type="button"
        disabled={isBusy}
        aria-busy={isBusy}
        aria-expanded={isExpanded}
        aria-label={`${isExpanded ? "Collapse" : "Expand"} ${branch.label} (${countText})`}
        onClick={(event) => {
          event.stopPropagation();
          actions.onToggleBranch(branch);
        }}
        className="nodrag nopan flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-l-xl px-3 py-2 text-left transition-colors hover:bg-muted/50 disabled:pointer-events-none disabled:opacity-60"
      >
        <span
          className={cn(
            "flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/50",
            color.bg,
          )}
        >
          <EntityIcon entity={branch.target} className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs font-semibold text-foreground">
            {branch.label}
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 text-2xs text-muted-foreground">
            <span className="tabular-nums">{countText}</span>
            <span aria-hidden>·</span>
            <span className="font-medium text-foreground/80">
              {isExpanded ? "Collapse" : "Expand"}
            </span>
          </div>
        </div>
        {isBusy ? (
          <Spinner size="sm" className="shrink-0" />
        ) : (
          <Badge
            variant="outline"
            className="shrink-0 bg-card px-1.5 py-0.5 text-2xs font-semibold text-muted-foreground tabular-nums"
          >
            {branch.totalCount}
          </Badge>
        )}
      </button>

      {hasMore ? (
        <button
          type="button"
          disabled={isBusy}
          aria-busy={isBusy}
          aria-label={`Load more ${branch.label}`}
          onClick={(event) => {
            event.stopPropagation();
            actions.onMoreBranch(branch);
          }}
          className="nodrag nopan flex shrink-0 cursor-pointer items-center gap-0.5 rounded-r-xl border-l border-border/80 px-2.5 text-2xs font-semibold text-primary transition-colors hover:bg-primary/10 disabled:pointer-events-none disabled:opacity-50"
        >
          <PlusIcon className="size-3 shrink-0" aria-hidden />
          <span>More</span>
        </button>
      ) : null}
    </div>
  );
});

const GraphGroupNode = memo(function GraphGroupNode({
  data,
  selected,
}: NodeProps<GraphGroupFlowNode>) {
  const actions = useGraphCanvasActions();
  const color = entityColorFor(data.entityKind);

  return (
    <div
      className={cn(
        "flex h-full w-full flex-col overflow-hidden rounded-2xl border border-dashed transition-colors duration-150",
        selected
          ? "border-primary/70 ring-1 ring-primary/30"
          : "border-border/90",
      )}
      style={{
        backgroundColor: `color-mix(in oklab, ${color.accent} 5%, transparent)`,
      }}
      data-collapsed={data.collapsed}
    >
      <div
        className="flex items-center justify-between gap-2 border-b border-dashed border-border/75 px-3 py-2"
        style={{
          backgroundColor: `color-mix(in oklab, ${color.accent} 10%, var(--card))`,
        }}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            aria-expanded={!data.collapsed}
            aria-label={`${data.collapsed ? "Expand" : "Collapse"} ${data.label} group`}
            onClick={(event) => {
              event.stopPropagation();
              actions.onToggleGroupCollapse(data.id);
            }}
            className="nodrag nopan inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            {data.collapsed ? (
              <CaretRightIcon className="size-3.5" aria-hidden />
            ) : (
              <CaretDownIcon className="size-3.5" aria-hidden />
            )}
          </button>

          {data.entityKind ? (
            <EntityIcon
              entity={data.entityKind}
              className="size-3.5 shrink-0"
            />
          ) : null}

          <span className="truncate text-xs font-semibold text-foreground">
            {data.label}
          </span>

          {data.subtitle ? (
            <span className="truncate text-2xs text-muted-foreground">
              {data.subtitle}
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <Badge
            variant="outline"
            className="bg-card/90 px-2 py-0.5 text-2xs font-medium text-muted-foreground tabular-nums"
          >
            {countLabel(data.memberCount, "record")}
          </Badge>
          {data.spendTotal !== undefined && data.spendTotal > 0 ? (
            <Badge
              variant="secondary"
              className="bg-primary/12 px-2 py-0.5 text-2xs font-semibold text-primary tabular-nums"
            >
              {formatCurrency(data.spendTotal)}
            </Badge>
          ) : null}
        </div>
      </div>
    </div>
  );
});

export const GRAPH_NODE_TYPES = {
  record: GraphRecordNode,
  branch: GraphBranchNode,
  group: GraphGroupNode,
};
