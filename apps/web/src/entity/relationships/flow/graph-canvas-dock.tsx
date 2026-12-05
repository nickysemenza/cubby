import { ArrowsClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowsClockwise";
import { ArrowsOutSimpleIcon } from "@phosphor-icons/react/dist/csr/ArrowsOutSimple";
import { ArrowUUpLeftIcon } from "@phosphor-icons/react/dist/csr/ArrowUUpLeft";
import { ArrowUUpRightIcon } from "@phosphor-icons/react/dist/csr/ArrowUUpRight";
import { CaretDownIcon } from "@phosphor-icons/react/dist/csr/CaretDown";
import { CirclesThreeIcon } from "@phosphor-icons/react/dist/csr/CirclesThree";
import { ClockIcon } from "@phosphor-icons/react/dist/csr/Clock";
import { CrosshairIcon } from "@phosphor-icons/react/dist/csr/Crosshair";
import { CurrencyDollarIcon } from "@phosphor-icons/react/dist/csr/CurrencyDollar";
import { CursorIcon } from "@phosphor-icons/react/dist/csr/Cursor";
import { DotsThreeVerticalIcon } from "@phosphor-icons/react/dist/csr/DotsThreeVertical";
import { DownloadSimpleIcon } from "@phosphor-icons/react/dist/csr/DownloadSimple";
import { FlowArrowIcon } from "@phosphor-icons/react/dist/csr/FlowArrow";
import { HandIcon } from "@phosphor-icons/react/dist/csr/Hand";
import { HeartbeatIcon } from "@phosphor-icons/react/dist/csr/Heartbeat";
import { LockIcon } from "@phosphor-icons/react/dist/csr/Lock";
import { LockOpenIcon } from "@phosphor-icons/react/dist/csr/LockOpen";
import { MapTrifoldIcon } from "@phosphor-icons/react/dist/csr/MapTrifold";
import { MinusIcon } from "@phosphor-icons/react/dist/csr/Minus";
import { PaletteIcon } from "@phosphor-icons/react/dist/csr/Palette";
import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import { PushPinSlashIcon } from "@phosphor-icons/react/dist/csr/PushPinSlash";
import { TargetIcon } from "@phosphor-icons/react/dist/csr/Target";
import { TreeStructureIcon } from "@phosphor-icons/react/dist/csr/TreeStructure";
import { Panel, useStore } from "@xyflow/react";
import { cn } from "cn";

import { formatCount } from "~/lib/number-format";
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
import { LazyTooltip } from "~/ui/primitives/tooltip";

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
    return <TreeStructureIcon className="size-3.5" aria-hidden />;
  if (mode === "cluster")
    return <CirclesThreeIcon className="size-3.5" aria-hidden />;
  return <FlowArrowIcon className="size-3.5" aria-hidden />;
}

function LensIcon({ mode }: { mode: GraphLensMode }) {
  if (mode === "spend")
    return <CurrencyDollarIcon className="size-3.5" aria-hidden />;
  if (mode === "health")
    return <HeartbeatIcon className="size-3.5" aria-hidden />;
  if (mode === "recency") return <ClockIcon className="size-3.5" aria-hidden />;
  return <PaletteIcon className="size-3.5" aria-hidden />;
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
  const storeZoom = useStore((state) => Math.round(state.transform[2] * 100));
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
        <CaretDownIcon className="size-2.5 text-muted-foreground" aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="top"
        align="center"
        sideOffset={8}
        className="min-w-44"
      >
        <DropdownMenuItem onClick={onFitAll}>
          <ArrowsOutSimpleIcon aria-hidden />
          <span>Fit all</span>
          <DropdownMenuShortcut>0</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onFitFocus}>
          <CrosshairIcon aria-hidden />
          <span>Fit focus</span>
          <DropdownMenuShortcut>F</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onCenterSelection}>
          <TargetIcon aria-hidden />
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
        <CaretDownIcon className="size-2.5 text-muted-foreground" aria-hidden />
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
          <ArrowsClockwiseIcon aria-hidden />
          <span>Reorganize</span>
        </DropdownMenuItem>
        {onClearPins ? (
          <DropdownMenuItem disabled={pinnedCount === 0} onClick={onClearPins}>
            <PushPinSlashIcon aria-hidden />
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
        <CaretDownIcon className="size-2.5 text-muted-foreground" aria-hidden />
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
        <DotsThreeVerticalIcon aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="top"
        align="end"
        sideOffset={8}
        className="min-w-48"
      >
        <DropdownMenuItem onClick={onReorganize}>
          <ArrowsClockwiseIcon aria-hidden />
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
          <TargetIcon aria-hidden />
          <span>Center selection</span>
        </DropdownMenuItem>
        {onExportSvg ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={onExportSvg}>
              <DownloadSimpleIcon aria-hidden />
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
          <LazyTooltip
            content={
              <span className="flex items-center gap-1.5">
                Select <Kbd>V</Kbd>
              </span>
            }
          >
            <Button
              variant={toolMode === "select" ? "secondary" : "ghost"}
              size="icon-sm"
              mobileSize="compact"
              aria-label="Select tool"
              aria-pressed={toolMode === "select"}
              onClick={() => onToolModeChange("select")}
            >
              <CursorIcon aria-hidden />
            </Button>
          </LazyTooltip>
          <LazyTooltip
            content={
              <span className="flex items-center gap-1.5">
                Pan <Kbd>H</Kbd>
              </span>
            }
          >
            <Button
              variant={toolMode === "pan" ? "secondary" : "ghost"}
              size="icon-sm"
              mobileSize="compact"
              aria-label="Pan tool"
              aria-pressed={toolMode === "pan"}
              onClick={() => onToolModeChange("pan")}
            >
              <HandIcon aria-hidden />
            </Button>
          </LazyTooltip>
        </fieldset>

        <Separator orientation="vertical" className="h-4" />

        <fieldset
          className="m-0 flex items-center gap-0.5 border-0 p-0"
          aria-label="Zoom controls"
        >
          <LazyTooltip
            content={
              <span className="flex items-center gap-1.5">
                Zoom out <Kbd>-</Kbd>
              </span>
            }
          >
            <Button
              variant="ghost"
              size="icon-sm"
              mobileSize="compact"
              aria-label="Zoom out"
              onClick={onZoomOut}
            >
              <MinusIcon aria-hidden />
            </Button>
          </LazyTooltip>
          <ZoomPresetMenu
            zoomPercent={zoomPercent}
            onZoomTo={onZoomTo}
            onFitAll={onFitAll}
            onFitFocus={onFitFocus}
            onCenterSelection={onCenterSelection}
          />
          <LazyTooltip
            content={
              <span className="flex items-center gap-1.5">
                Zoom in <Kbd>+</Kbd>
              </span>
            }
          >
            <Button
              variant="ghost"
              size="icon-sm"
              mobileSize="compact"
              aria-label="Zoom in"
              onClick={onZoomIn}
            >
              <PlusIcon aria-hidden />
            </Button>
          </LazyTooltip>
        </fieldset>

        <Separator orientation="vertical" className="h-4" />

        <fieldset
          className="m-0 flex items-center gap-0.5 border-0 p-0"
          aria-label="History"
        >
          <LazyTooltip content="Undo">
            <Button
              variant="ghost"
              size="icon-sm"
              mobileSize="compact"
              aria-label="Undo"
              disabled={!canUndo}
              onClick={onUndo}
            >
              <ArrowUUpLeftIcon aria-hidden />
            </Button>
          </LazyTooltip>
          <LazyTooltip content="Redo">
            <Button
              variant="ghost"
              size="icon-sm"
              mobileSize="compact"
              aria-label="Redo"
              disabled={!canRedo}
              onClick={onRedo}
            >
              <ArrowUUpRightIcon aria-hidden />
            </Button>
          </LazyTooltip>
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

        <LazyTooltip content={locked ? "Unlock canvas" : "Lock canvas"}>
          <Button
            variant={locked ? "secondary" : "ghost"}
            size="icon-sm"
            mobileSize="compact"
            aria-label={locked ? "Unlock canvas" : "Lock canvas"}
            aria-pressed={locked}
            onClick={onToggleLock}
          >
            {locked ? <LockIcon aria-hidden /> : <LockOpenIcon aria-hidden />}
          </Button>
        </LazyTooltip>

        <LazyTooltip content={showMiniMap ? "Hide minimap" : "Show minimap"}>
          <Button
            variant={showMiniMap ? "secondary" : "ghost"}
            size="icon-sm"
            mobileSize="compact"
            aria-label={showMiniMap ? "Hide minimap" : "Show minimap"}
            aria-pressed={showMiniMap}
            onClick={onToggleMiniMap}
          >
            <MapTrifoldIcon aria-hidden />
          </Button>
        </LazyTooltip>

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
