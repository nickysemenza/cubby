import type { Entity } from "@cubby/schemas/entity";
import { preferredImageUrl } from "@cubby/schemas/image-summary";
import { countLabel } from "@cubby/schemas/values/pluralize";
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
import { formatCurrency, formatPercent } from "~/lib/number-format";
import { HANDLE_POSITIONS } from "~/ui/data-ink/graph-flow-primitives";
import { MeterBar } from "~/ui/data-ink/meter-bar";
import { Image } from "~/ui/domain/image";
import { AddIcon } from "~/ui/icons/add.gen";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { ErrorIcon } from "~/ui/icons/error.gen";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { FocusIcon } from "~/ui/icons/focus.gen";
import { HideIcon } from "~/ui/icons/hide.gen";
import { MaximizeIcon } from "~/ui/icons/maximize.gen";
import { PathIcon } from "~/ui/icons/path.gen";
import { PinIcon } from "~/ui/icons/pin.gen";
import { ShowIcon } from "~/ui/icons/show.gen";
import { TimeIcon } from "~/ui/icons/time.gen";
import { UnpinIcon } from "~/ui/icons/unpin.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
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

const DEFAULT_ENTITY_COLOR: EntityColor = {
  accent: "var(--slate)",
  bg: "bg-slate/15",
  text: "text-slate",
  border: "border-l-slate",
};

export function entityColorFor(entityKind: Entity | undefined): EntityColor {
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
            "!size-2 !rounded-full !border-[1.5px] !transition-[opacity,transform,border-color,background-color] !duration-(--brand-motion-fast) !ease-cozy",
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
  const canExpand = !data.isExpanded || data.expandableBranchCount > 0;
  const isIsolated = interaction.isolatedNodeId === data.key;
  const isPathOrigin = interaction.pathStartKey === data.key;

  const toolbarButtonClass =
    "inline-flex items-center gap-1 rounded-md px-2 py-1 text-2xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 cursor-pointer";

  return (
    <NodeToolbar
      isVisible={selected}
      position={Position.Top}
      offset={8}
      className="nodrag nopan flex items-center gap-0.5 rounded-sheet border border-border bg-sheet p-1 shadow-overlay"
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
            <MaximizeIcon className="size-3.5 shrink-0" aria-hidden />
          )}
          <span className="tabular-nums">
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
          <HideIcon className="size-3.5 shrink-0" aria-hidden />
        ) : (
          <ShowIcon className="size-3.5 shrink-0" aria-hidden />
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
          <UnpinIcon className="size-3.5 shrink-0" aria-hidden />
        ) : (
          <PinIcon className="size-3.5 shrink-0" aria-hidden />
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
        <FocusIcon className="size-3.5 shrink-0" aria-hidden />
        <span>Focus</span>
      </button>

      {data.href ? (
        <a
          href={data.href}
          className={toolbarButtonClass}
          aria-label={`Open ${record.label}`}
          onClick={(event) => event.stopPropagation()}
        >
          <ExternalLinkIcon className="size-3.5 shrink-0" aria-hidden />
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
      interaction.maxSpend > 0 && data.spendAmount > 0
        ? Math.min(1, Math.max(0, data.spendAmount / interaction.maxSpend))
        : 0;
    const ratioPct = ratio * 100;
    return (
      <div className={cn("space-y-1", compact ? "mt-1.5" : "mt-2")}>
        <div className="flex items-center justify-between gap-2">
          <Badge
            variant="secondary"
            className="bg-domain-finance-surface px-1.5 py-0.5 text-2xs font-semibold text-domain-finance tabular-nums"
          >
            {formatCurrency(data.spendAmount)}
          </Badge>
          {!compact && interaction.maxSpend > 0 && data.spendAmount > 0 ? (
            <span className="text-2xs text-muted-foreground tabular-nums">
              {formatPercent(ratio, { maximumFractionDigits: 0 })} of peak
            </span>
          ) : null}
        </div>
        <MeterBar
          value={ratioPct > 0 ? Math.max(4, ratioPct) : 0}
          max={100}
          size="xs"
          fillClassName="bg-domain-finance"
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
            <ErrorIcon className="size-3 shrink-0" aria-hidden />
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
          <TimeIcon className="size-3 shrink-0" aria-hidden />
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
          <dt
            className="truncate text-2xs text-muted-foreground"
            title={fact.label}
          >
            {fact.label}
          </dt>
          <dd
            className="mt-0.5 truncate text-xs font-medium text-foreground tabular-nums"
            title={String(fact.value)}
          >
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
  const showExpand = data.expandableBranchCount > 0 || !data.isExpanded;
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
        className="nodrag nopan relative inline-flex min-h-6 cursor-pointer items-center gap-1 rounded-full border border-border bg-well px-2 py-0.5 text-2xs font-medium text-foreground tabular-nums transition-colors outline-none hover:border-primary/50 hover:bg-fill-2 focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:top-1/2 [@media(pointer:coarse)]:after:left-1/2 [@media(pointer:coarse)]:after:size-11 [@media(pointer:coarse)]:after:-translate-x-1/2 [@media(pointer:coarse)]:after:-translate-y-1/2"
      >
        {data.isBusy ? (
          <Spinner size="sm" />
        ) : (
          <AddIcon className="size-3 shrink-0" aria-hidden />
        )}
        <span>{badgeLabel}</span>
      </button>
    </div>
  );
}

function MacroRecordCard({
  data,
  color,
  showHealth,
}: {
  data: FlowData<GraphNodeViewModel>;
  color: EntityColor;
  showHealth: boolean;
}) {
  const { record } = data;
  const degreeText =
    data.hiddenConnections > 0
      ? `+${data.hiddenConnections}`
      : data.totalConnections > 0
        ? String(data.totalConnections)
        : null;
  const isCritical = showHealth && data.healthStatus === "critical";
  const isWarning = showHealth && data.healthStatus === "warning";

  return (
    <div
      className="flex min-h-0 w-full flex-1 items-center gap-2.5 px-3 py-2"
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
      {isCritical || isWarning ? (
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-0.5 rounded-chip px-1.5 py-0.5 text-2xs font-medium",
            isCritical
              ? "bg-destructive-surface text-destructive"
              : "bg-warning-surface text-warning-ink",
          )}
          title={data.healthLabel ?? (isCritical ? "Critical" : "Warning")}
        >
          {isCritical ? (
            <ErrorIcon className="size-3 shrink-0" aria-hidden="true" />
          ) : (
            <WarningIcon className="size-3 shrink-0" aria-hidden="true" />
          )}
          <span className="sr-only">
            {data.healthLabel ?? (isCritical ? "Critical" : "Warning")}
          </span>
        </span>
      ) : null}
      {degreeText ? (
        <Badge
          variant="outline"
          className="shrink-0 bg-sheet px-2 py-0.5 text-2xs font-semibold text-muted-foreground tabular-nums"
        >
          {degreeText}
        </Badge>
      ) : null}
    </div>
  );
}

const GraphRecordNode = memo(function GraphRecordNode({
  data,
  selected: flowSelected,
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
  const selected = flowSelected || interaction.focusedNodeId === data.key;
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

  const depthPillText = data.isRoot
    ? "Focus"
    : data.depth > 0
      ? countLabel(data.depth, "link")
      : "No visible path";

  const handleActive =
    isHovered || Boolean(selected) || interaction.pathStartKey !== undefined;

  return (
    <div
      className={cn(
        "relative flex h-full w-full flex-col overflow-hidden rounded-sheet border bg-sheet text-foreground transition-opacity duration-(--brand-motion-fast) ease-cozy",
        selected && "border-primary ring-2 ring-primary/35",
        !selected && isPathOrigin && "border-primary ring-2 ring-primary/45",
        !selected &&
          !isPathOrigin &&
          isHealthCritical &&
          "border-destructive ring-2 ring-destructive/40",
        !selected &&
          !isPathOrigin &&
          !isHealthCritical &&
          isHealthWarning &&
          "border-warning-ink ring-2 ring-warning-ink/40",
        !selected &&
          !isPathOrigin &&
          !isHealthCritical &&
          !isHealthWarning &&
          (isHovered ? "border-primary/60" : "border-border"),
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
        <MacroRecordCard
          data={data}
          color={color}
          showHealth={interaction.lens === "health"}
        />
      ) : (
        <RecordNodeBody
          data={data}
          color={color}
          depthPillText={depthPillText}
          zoomTier={zoomTier}
          interaction={interaction}
          actions={actions}
        />
      )}
    </div>
  );
});

function RecordNodeBody({
  data,
  color,
  depthPillText,
  zoomTier,
  interaction,
  actions,
}: {
  data: GraphRecordFlowNode["data"];
  color: ReturnType<typeof entityColorFor>;
  depthPillText: string;
  zoomTier: ReturnType<typeof useFlowZoomTier>;
  interaction: ReturnType<typeof useGraphCanvasInteraction>;
  actions: ReturnType<typeof useGraphCanvasActions>;
}) {
  const { record } = data;
  return (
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
        <span
          className="min-w-0 flex-1 truncate text-2xs font-medium text-muted-foreground"
          title={entityLabel(record.entityKind)}
        >
          {entityLabel(record.entityKind)}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {data.isPinned ? (
            <span
              className="inline-flex size-5 items-center justify-center rounded-md bg-well text-muted-foreground"
              title="Pinned"
              aria-label="Pinned"
            >
              <PinIcon className="size-3" weight="fill" aria-hidden />
            </span>
          ) : null}
          <Badge
            variant="secondary"
            className={cn(
              "px-1.5 py-0.5 text-2xs font-medium tabular-nums",
              data.isRoot ? cn(color.bg, color.text) : "text-muted-foreground",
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
            className="thumbnail-ring size-10 shrink-0 rounded-chip bg-well object-contain"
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
  );
}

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
        "relative flex h-full w-full items-stretch rounded-sheet border bg-sheet text-foreground transition-opacity duration-(--brand-motion-fast) ease-cozy",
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
          <div
            className="truncate text-xs font-semibold text-foreground"
            title={branch.label}
          >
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
          <AddIcon className="size-3 shrink-0" aria-hidden />
          <span>More</span>
        </button>
      ) : null}
    </div>
  );
});

const GraphGroupNode = memo(function GraphGroupNode({
  data,
}: NodeProps<GraphGroupFlowNode>) {
  const actions = useGraphCanvasActions();
  const color = entityColorFor(data.entityKind);

  return (
    <div
      className={cn(
        "flex h-full w-full flex-col overflow-hidden rounded-sheet border border-dashed transition-colors duration-(--brand-motion-fast) ease-cozy",
        "border-border/90",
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
            className="nodrag nopan relative inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:top-1/2 [@media(pointer:coarse)]:after:left-1/2 [@media(pointer:coarse)]:after:size-11 [@media(pointer:coarse)]:after:-translate-x-1/2 [@media(pointer:coarse)]:after:-translate-y-1/2"
          >
            {data.collapsed ? (
              <ChevronRightIcon className="size-3.5" aria-hidden />
            ) : (
              <ChevronDownIcon className="size-3.5" aria-hidden />
            )}
          </button>

          {data.entityKind ? (
            <EntityIcon
              entity={data.entityKind}
              className="size-3.5 shrink-0"
            />
          ) : null}

          <span
            className="truncate text-xs font-semibold text-foreground"
            title={data.label}
          >
            {data.label}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <Badge
            variant="outline"
            className="bg-sheet px-2 py-0.5 text-2xs font-medium text-muted-foreground tabular-nums"
          >
            {countLabel(data.memberCount, "record")}
          </Badge>
          {data.spendTotal !== undefined ? (
            <Badge
              variant="secondary"
              className="bg-domain-finance-surface px-2 py-0.5 text-2xs font-semibold text-domain-finance tabular-nums"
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
