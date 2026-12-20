import { Panel, useViewportStore } from "@xyflow/react";
import { cn } from "cn";

import { formatCount } from "~/lib/number-format";
import { GraphDockButton } from "~/ui/data-ink/graph-flow-primitives";
import { AppearanceIcon } from "~/ui/icons/appearance.gen";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ClusterIcon } from "~/ui/icons/cluster.gen";
import { DownloadIcon } from "~/ui/icons/download.gen";
import { FlowIcon } from "~/ui/icons/flow.gen";
import { FocusIcon } from "~/ui/icons/focus.gen";
import { HealthIcon } from "~/ui/icons/health.gen";
import { HierarchyIcon } from "~/ui/icons/hierarchy.gen";
import { HistoryIcon } from "~/ui/icons/history.gen";
import { LockIcon } from "~/ui/icons/lock.gen";
import { MaximizeIcon } from "~/ui/icons/maximize.gen";
import { MinimapIcon } from "~/ui/icons/minimap.gen";
import { MoneyIcon } from "~/ui/icons/money.gen";
import { MoreIcon } from "~/ui/icons/more.gen";
import { PanToolIcon } from "~/ui/icons/pan-tool.gen";
import { RedoIcon } from "~/ui/icons/redo.gen";
import { RefreshIcon } from "~/ui/icons/refresh.gen";
import { SelectToolIcon } from "~/ui/icons/select-tool.gen";
import { UndoIcon } from "~/ui/icons/undo.gen";
import { UnlockIcon } from "~/ui/icons/unlock.gen";
import { UnpinIcon } from "~/ui/icons/unpin.gen";
import { ZoomInIcon } from "~/ui/icons/zoom-in.gen";
import { ZoomOutIcon } from "~/ui/icons/zoom-out.gen";
import { Button } from "~/ui/primitives/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";
import { Kbd } from "~/ui/primitives/kbd";
import { Separator } from "~/ui/primitives/separator";

import type { FlowToolMode } from "./flow-studio-shell";
import type {
  GraphGroupingMode,
  GraphLayoutMode,
  GraphLensMode,
} from "./graph-flow-types";

export interface GraphCanvasDockProps {
  toolMode: FlowToolMode;
  onToolModeChange: (mode: FlowToolMode) => void;
  layoutMode: GraphLayoutMode;
  onLayoutModeChange: (mode: GraphLayoutMode) => void;
  groupingMode: GraphGroupingMode;
  onGroupingModeChange: (mode: GraphGroupingMode) => void;
  lensMode: GraphLensMode;
  onLensModeChange: (mode: GraphLensMode) => void;
  locked: boolean;
  onToggleLock: () => void;
  showMiniMap: boolean;
  onToggleMiniMap: () => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onZoomTo: (zoom: number) => void;
  onFitAll: () => void;
  onFitFocus: () => void;
  onCenterSelection: () => void;
  onReorganize: () => void;
  onClearPins?: () => void;
  pinnedCount?: number;
  showSiblings?: boolean;
  onToggleSiblings?: () => void;
  onCollapseAll?: () => void;
  onExportSvg?: () => void;
  /** Optional override when zoom is tracked externally; defaults to live React Flow transform. */
  zoomPercent?: number;
  className?: string;
}

const LAYOUT_OPTIONS: ReadonlyArray<{
  value: GraphLayoutMode;
  label: string;
  shortLabel: string;
}> = [
  { value: "layered", label: "Layered Flow", shortLabel: "Layered" },
  { value: "radial", label: "Tidy Radial", shortLabel: "Radial" },
  { value: "cluster", label: "Organic Cluster", shortLabel: "Cluster" },
];

const GROUPING_OPTIONS: ReadonlyArray<{
  value: GraphGroupingMode;
  label: string;
}> = [
  { value: "none", label: "None" },
  { value: "entityKind", label: "Entity type" },
  { value: "container", label: "Container" },
];

const LENS_OPTIONS: ReadonlyArray<{
  value: GraphLensMode;
  label: string;
}> = [
  { value: "domain", label: "Domain" },
  { value: "spend", label: "Spend" },
  { value: "health", label: "Health" },
  { value: "recency", label: "Recency" },
];

function LayoutIcon({ mode }: { mode: GraphLayoutMode }) {
  if (mode === "radial")
    return <HierarchyIcon className="size-3.5" aria-hidden />;
  if (mode === "cluster")
    return <ClusterIcon className="size-3.5" aria-hidden />;
  return <FlowIcon className="size-3.5" aria-hidden />;
}

function LensIcon({ mode }: { mode: GraphLensMode }) {
  if (mode === "spend") return <MoneyIcon className="size-3.5" aria-hidden />;
  if (mode === "health") return <HealthIcon className="size-3.5" aria-hidden />;
  if (mode === "recency")
    return <HistoryIcon className="size-3.5" aria-hidden />;
  return <AppearanceIcon className="size-3.5" aria-hidden />;
}

function ZoomPresetMenu({
  zoomPercent,
  onZoomTo,
  onFitAll,
  onFitFocus,
  onCenterSelection,
}: {
  zoomPercent?: number;
  onZoomTo: (zoom: number) => void;
  onFitAll: () => void;
  onFitFocus: () => void;
  onCenterSelection: () => void;
}) {
  const storeZoom = useViewportStore((state) =>
    Math.round(state.transform[2] * 100),
  );
  const displayZoom = zoomPercent ?? storeZoom;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            mobileSize="compact"
            aria-label={`Zoom level ${displayZoom}%`}
            className="min-w-13 gap-0.5 px-1.5 font-mono text-2xs tabular-nums"
          />
        }
      >
        <span>{displayZoom}%</span>
        <ChevronDownIcon
          className="size-2.5 text-muted-foreground"
          aria-hidden
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="top"
        align="center"
        sideOffset={8}
        className="min-w-44"
      >
        <DropdownMenuItem onClick={onFitAll}>
          <MaximizeIcon aria-hidden />
          <span>Fit all</span>
          <DropdownMenuShortcut>0</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onFitFocus}>
          <FocusIcon aria-hidden />
          <span>Fit focus</span>
          <DropdownMenuShortcut>F</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onCenterSelection}>
          <FocusIcon aria-hidden />
          <span>Center selection</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => onZoomTo(0.5)}>
          <span className="tabular-nums">50%</span>
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => onZoomTo(1)}>
          <span className="tabular-nums">100%</span>
          <DropdownMenuShortcut>1</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => onZoomTo(1.5)}>
          <span className="tabular-nums">150%</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function DockLayoutMenu({
  layoutMode,
  onLayoutModeChange,
  groupingMode,
  onGroupingModeChange,
  onReorganize,
  onClearPins,
  pinnedCount = 0,
}: {
  layoutMode: GraphLayoutMode;
  onLayoutModeChange: (mode: GraphLayoutMode) => void;
  groupingMode: GraphGroupingMode;
  onGroupingModeChange: (mode: GraphGroupingMode) => void;
  onReorganize: () => void;
  onClearPins?: () => void;
  pinnedCount?: number;
}) {
  const activeOption =
    LAYOUT_OPTIONS.find((option) => option.value === layoutMode) ??
    LAYOUT_OPTIONS[0];

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            mobileSize="compact"
            aria-label="Layout options"
            className="gap-1 px-2 text-xs"
          />
        }
      >
        <LayoutIcon mode={layoutMode} />
        <span className="hidden sm:inline">{activeOption?.shortLabel}</span>
        <ChevronDownIcon
          className="size-2.5 text-muted-foreground"
          aria-hidden
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="top"
        align="center"
        sideOffset={8}
        className="min-w-52"
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel>Layout</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={layoutMode}
            onValueChange={(next) => {
              const matched = LAYOUT_OPTIONS.find(
                (option) => option.value === next,
              );
              if (matched) onLayoutModeChange(matched.value);
            }}
          >
            {LAYOUT_OPTIONS.map((option) => (
              <DropdownMenuRadioItem key={option.value} value={option.value}>
                <LayoutIcon mode={option.value} />
                <span>{option.label}</span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={onReorganize}>
          <RefreshIcon aria-hidden />
          <span>Reorganize</span>
        </DropdownMenuItem>
        {onClearPins ? (
          <DropdownMenuItem disabled={pinnedCount === 0} onClick={onClearPins}>
            <UnpinIcon aria-hidden />
            <span>Clear pins</span>
            {pinnedCount > 0 ? (
              <span className="ml-auto font-mono text-2xs text-muted-foreground tabular-nums">
                {formatCount(pinnedCount)}
              </span>
            ) : null}
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel>Group by</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={groupingMode}
            onValueChange={(next) => {
              const matched = GROUPING_OPTIONS.find(
                (option) => option.value === next,
              );
              if (matched) onGroupingModeChange(matched.value);
            }}
          >
            {GROUPING_OPTIONS.map((option) => (
              <DropdownMenuRadioItem key={option.value} value={option.value}>
                <span>{option.label}</span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function DockLensMenu({
  lensMode,
  onLensModeChange,
}: {
  lensMode: GraphLensMode;
  onLensModeChange: (mode: GraphLensMode) => void;
}) {
  const activeOption =
    LENS_OPTIONS.find((option) => option.value === lensMode) ?? LENS_OPTIONS[0];

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant={lensMode === "domain" ? "ghost" : "secondary"}
            size="sm"
            mobileSize="compact"
            aria-label="Lens mode"
            className="gap-1 px-2 text-xs"
          />
        }
      >
        <LensIcon mode={lensMode} />
        <span className="hidden sm:inline">{activeOption?.label}</span>
        <ChevronDownIcon
          className="size-2.5 text-muted-foreground"
          aria-hidden
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="top"
        align="center"
        sideOffset={8}
        className="min-w-44"
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel>Lens</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={lensMode}
            onValueChange={(next) => {
              const matched = LENS_OPTIONS.find(
                (option) => option.value === next,
              );
              if (matched) onLensModeChange(matched.value);
            }}
          >
            {LENS_OPTIONS.map((option) => (
              <DropdownMenuRadioItem key={option.value} value={option.value}>
                <LensIcon mode={option.value} />
                <span>{option.label}</span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function DockMapOptionsMenu({
  onReorganize,
  onCenterSelection,
  showSiblings,
  onToggleSiblings,
  onCollapseAll,
  onExportSvg,
}: {
  onReorganize: () => void;
  onCenterSelection: () => void;
  showSiblings?: boolean;
  onToggleSiblings?: () => void;
  onCollapseAll?: () => void;
  onExportSvg?: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            mobileSize="compact"
            aria-label="Map options"
          />
        }
      >
        <MoreIcon aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="top"
        align="end"
        sideOffset={8}
        className="min-w-48"
      >
        <DropdownMenuItem onClick={onReorganize}>
          <RefreshIcon aria-hidden />
          <span>Reorganize</span>
        </DropdownMenuItem>
        {onToggleSiblings ? (
          <DropdownMenuItem onClick={onToggleSiblings}>
            <span>{showSiblings ? "Focus view" : "Show wider network"}</span>
          </DropdownMenuItem>
        ) : null}
        {onCollapseAll ? (
          <DropdownMenuItem onClick={onCollapseAll}>
            <span>Collapse all</span>
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem onClick={onCenterSelection}>
          <FocusIcon aria-hidden />
          <span>Center selection</span>
        </DropdownMenuItem>
        {onExportSvg ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={onExportSvg}>
              <DownloadIcon aria-hidden />
              <span>Export SVG</span>
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Floating bottom-left Flowly-inspired control dock inside React Flow. */
export function GraphCanvasDock({
  toolMode,
  onToolModeChange,
  layoutMode,
  onLayoutModeChange,
  groupingMode,
  onGroupingModeChange,
  lensMode,
  onLensModeChange,
  locked,
  onToggleLock,
  showMiniMap,
  onToggleMiniMap,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  onZoomIn,
  onZoomOut,
  onZoomTo,
  onFitAll,
  onFitFocus,
  onCenterSelection,
  onReorganize,
  onClearPins,
  pinnedCount,
  showSiblings,
  onToggleSiblings,
  onCollapseAll,
  onExportSvg,
  zoomPercent,
  className,
}: GraphCanvasDockProps) {
  return (
    <Panel position="bottom-left" className={cn("m-3!", className)}>
      <div
        role="toolbar"
        aria-label="Canvas controls"
        className="flex flex-wrap items-center gap-1 rounded-xl bg-card/95 p-1 text-card-foreground shadow-sm ring-1 ring-border backdrop-blur-sm"
      >
        <fieldset
          className="m-0 flex items-center gap-0.5 border-0 p-0"
          aria-label="Pointer tool"
        >
          <GraphDockButton
            label="Select tool"
            tooltip={
              <span className="flex items-center gap-1.5">
                Select <Kbd>V</Kbd>
              </span>
            }
            pressed={toolMode === "select"}
            onClick={() => onToolModeChange("select")}
          >
            <SelectToolIcon aria-hidden />
          </GraphDockButton>
          <GraphDockButton
            label="Pan tool"
            tooltip={
              <span className="flex items-center gap-1.5">
                Pan <Kbd>H</Kbd>
              </span>
            }
            pressed={toolMode === "pan"}
            onClick={() => onToolModeChange("pan")}
          >
            <PanToolIcon aria-hidden />
          </GraphDockButton>
        </fieldset>

        <Separator orientation="vertical" className="h-4" />

        <fieldset
          className="m-0 flex items-center gap-0.5 border-0 p-0"
          aria-label="Zoom controls"
        >
          <GraphDockButton
            label="Zoom out"
            tooltip={
              <span className="flex items-center gap-1.5">
                Zoom out <Kbd>-</Kbd>
              </span>
            }
            onClick={onZoomOut}
          >
            <ZoomOutIcon aria-hidden />
          </GraphDockButton>
          <ZoomPresetMenu
            zoomPercent={zoomPercent}
            onZoomTo={onZoomTo}
            onFitAll={onFitAll}
            onFitFocus={onFitFocus}
            onCenterSelection={onCenterSelection}
          />
          <GraphDockButton
            label="Zoom in"
            tooltip={
              <span className="flex items-center gap-1.5">
                Zoom in <Kbd>+</Kbd>
              </span>
            }
            onClick={onZoomIn}
          >
            <ZoomInIcon aria-hidden />
          </GraphDockButton>
        </fieldset>

        <Separator orientation="vertical" className="h-4" />

        <fieldset
          className="m-0 flex items-center gap-0.5 border-0 p-0"
          aria-label="History"
        >
          <GraphDockButton label="Undo" disabled={!canUndo} onClick={onUndo}>
            <UndoIcon aria-hidden />
          </GraphDockButton>
          <GraphDockButton label="Redo" disabled={!canRedo} onClick={onRedo}>
            <RedoIcon aria-hidden />
          </GraphDockButton>
        </fieldset>

        <Separator orientation="vertical" className="h-4" />

        <DockLayoutMenu
          layoutMode={layoutMode}
          onLayoutModeChange={onLayoutModeChange}
          groupingMode={groupingMode}
          onGroupingModeChange={onGroupingModeChange}
          onReorganize={onReorganize}
          onClearPins={onClearPins}
          pinnedCount={pinnedCount}
        />

        <DockLensMenu lensMode={lensMode} onLensModeChange={onLensModeChange} />

        <Separator orientation="vertical" className="h-4" />

        <GraphDockButton
          label={locked ? "Unlock canvas" : "Lock canvas"}
          pressed={locked}
          onClick={onToggleLock}
        >
          {locked ? <LockIcon aria-hidden /> : <UnlockIcon aria-hidden />}
        </GraphDockButton>

        <GraphDockButton
          label={showMiniMap ? "Hide minimap" : "Show minimap"}
          pressed={showMiniMap}
          onClick={onToggleMiniMap}
        >
          <MinimapIcon aria-hidden />
        </GraphDockButton>

        <DockMapOptionsMenu
          onReorganize={onReorganize}
          onCenterSelection={onCenterSelection}
          showSiblings={showSiblings}
          onToggleSiblings={onToggleSiblings}
          onCollapseAll={onCollapseAll}
          onExportSvg={onExportSvg}
        />
      </div>
    </Panel>
  );
}
