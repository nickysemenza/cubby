import type { Entity } from "@cubby/schemas/entity";
import { countLabel } from "@cubby/shared/pluralize";
import { CaretDownIcon } from "@phosphor-icons/react/dist/csr/CaretDown";
import { CaretLeftIcon } from "@phosphor-icons/react/dist/csr/CaretLeft";
import { CaretRightIcon } from "@phosphor-icons/react/dist/csr/CaretRight";
import { CaretUpIcon } from "@phosphor-icons/react/dist/csr/CaretUp";
import { CurrencyDollarIcon } from "@phosphor-icons/react/dist/csr/CurrencyDollar";
import { GraphIcon } from "@phosphor-icons/react/dist/csr/Graph";
import { ListBulletsIcon } from "@phosphor-icons/react/dist/csr/ListBullets";
import { MagnifyingGlassIcon } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import { PushPinSimpleIcon } from "@phosphor-icons/react/dist/csr/PushPinSimple";
import { WarningCircleIcon } from "@phosphor-icons/react/dist/csr/WarningCircle";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import { cn } from "cn";
import { type RefObject, useState } from "react";

import { EntityIcon, entityLabel } from "~/entity/entities";
import { EntityGraphPicker } from "~/entity/relationships/entity-graph-picker";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Input } from "~/ui/primitives/input";
import { Kbd } from "~/ui/primitives/kbd";
import { Separator } from "~/ui/primitives/separator";
import { LazyTooltip } from "~/ui/primitives/tooltip";

import type { GraphSubgraphRollup } from "./graph-flow-types";

export type GraphViewMode = "map" | "list";

export interface GraphPinnedRootItem {
  key: string;
  entityKind: Entity;
  entityId: string;
  label: string;
  isPrimary?: boolean;
}

export interface GraphRelationshipTypeStat {
  key: string;
  label: string;
  count: number;
}

export interface GraphLeftRailProps {
  open: boolean;
  onToggleOpen: () => void;
  searchQuery: string;
  onSearchQueryChange: (query: string) => void;
  searchMatchCount: number;
  activeMatchIndex?: number;
  onPrevMatch: () => void;
  onNextMatch: () => void;
  searchInputRef?: RefObject<HTMLInputElement | null>;
  pinnedRoots: readonly GraphPinnedRootItem[];
  onAddRoot: (ref: { entity: Entity; id: string }) => void;
  onRemoveRoot: (item: GraphPinnedRootItem) => void;
  onSelectRoot?: (item: GraphPinnedRootItem) => void;
  depth: 1 | 2 | 3 | 4;
  onDepthChange: (depth: 1 | 2 | 3 | 4) => void;
  viewMode: GraphViewMode;
  onViewModeChange: (mode: GraphViewMode) => void;
  entityTypes: ReadonlyArray<{ entityKind: Entity; count: number }>;
  hiddenEntityKinds: ReadonlySet<Entity>;
  onToggleEntityKind: (entityKind: Entity) => void;
  onIsolateEntityKind?: (entityKind: Entity) => void;
  onResetEntityKinds: () => void;
  relationshipTypes: readonly GraphRelationshipTypeStat[];
  hiddenRelationshipTypes: ReadonlySet<string>;
  onToggleRelationshipType: (relationshipKey: string) => void;
  onResetRelationshipTypes: () => void;
  rollup: GraphSubgraphRollup;
  loadedNodeCount?: number;
  className?: string;
}

const DEPTH_CHOICES: ReadonlyArray<1 | 2 | 3 | 4> = [1, 2, 3, 4];

function SpotlightSearchSection({
  searchQuery,
  onSearchQueryChange,
  searchMatchCount,
  activeMatchIndex,
  onPrevMatch,
  onNextMatch,
  searchInputRef,
}: {
  searchQuery: string;
  onSearchQueryChange: (query: string) => void;
  searchMatchCount: number;
  activeMatchIndex?: number;
  onPrevMatch: () => void;
  onNextMatch: () => void;
  searchInputRef?: RefObject<HTMLInputElement | null>;
}) {
  const hasQuery = searchQuery.trim().length > 0;
  const matchSummary =
    activeMatchIndex !== undefined && searchMatchCount > 0
      ? `${formatCount(activeMatchIndex + 1)} / ${countLabel(searchMatchCount, "match")}`
      : countLabel(searchMatchCount, "match");

  return (
    <div className="shrink-0 space-y-2 border-b border-border p-3">
      <div className="relative flex items-center">
        <MagnifyingGlassIcon
          className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground"
          aria-hidden
        />
        <Input
          ref={searchInputRef}
          value={searchQuery}
          onChange={(event) => onSearchQueryChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && hasQuery && searchMatchCount > 0) {
              event.preventDefault();
              if (event.shiftKey) onPrevMatch();
              else onNextMatch();
            }
            if (event.key === "Escape" && hasQuery) {
              event.preventDefault();
              onSearchQueryChange("");
            }
          }}
          placeholder="Spotlight in map…"
          aria-label="Spotlight records in map"
          className="h-8 pr-8 pl-8 text-xs"
        />
        {hasQuery ? (
          <Button
            variant="ghost"
            size="icon-xs"
            mobileSize="compact"
            aria-label="Clear search"
            onClick={() => onSearchQueryChange("")}
            className="absolute right-1.5"
          >
            <XIcon className="size-3" aria-hidden />
          </Button>
        ) : (
          <Kbd className="absolute right-2">/</Kbd>
        )}
      </div>

      {hasQuery ? (
        <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground">
          <output className="tabular-nums">{matchSummary}</output>
          <div className="flex items-center gap-0.5">
            <Button
              variant="ghost"
              size="icon-xs"
              mobileSize="compact"
              aria-label="Previous match"
              disabled={searchMatchCount === 0}
              onClick={onPrevMatch}
            >
              <CaretUpIcon className="size-3" aria-hidden />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              mobileSize="compact"
              aria-label="Next match"
              disabled={searchMatchCount === 0}
              onClick={onNextMatch}
            >
              <CaretDownIcon className="size-3" aria-hidden />
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function MultiRootPinboardSection({
  pinnedRoots,
  onAddRoot,
  onRemoveRoot,
  onSelectRoot,
}: {
  pinnedRoots: readonly GraphPinnedRootItem[];
  onAddRoot: (ref: { entity: Entity; id: string }) => void;
  onRemoveRoot: (item: GraphPinnedRootItem) => void;
  onSelectRoot?: (item: GraphPinnedRootItem) => void;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);

  return (
    <section aria-label="Pinned map roots" className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-2xs font-medium tracking-wide text-muted-foreground uppercase">
          <PushPinSimpleIcon className="size-3" aria-hidden />
          <span>Map pinboard</span>
        </span>
        <Button
          variant="ghost"
          size="xs"
          mobileSize="compact"
          aria-expanded={pickerOpen}
          onClick={() => setPickerOpen((prev) => !prev)}
          className="text-2xs"
        >
          <PlusIcon className="size-3" aria-hidden />
          <span>{pickerOpen ? "Done" : "Add record"}</span>
        </Button>
      </div>

      {pickerOpen ? (
        <div className="rounded-md border border-border bg-muted/30 p-2">
          <EntityGraphPicker
            label="Add record to map"
            placeholder="Drop a record onto this map…"
            onSelect={(value) => {
              onAddRoot(value);
              setPickerOpen(false);
            }}
          />
        </div>
      ) : null}

      {pinnedRoots.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {pinnedRoots.map((item) => (
            <div
              key={item.key}
              className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-background px-1.5 py-0.5 text-2xs"
            >
              <EntityIcon
                entity={item.entityKind}
                className="size-3 shrink-0"
              />
              {onSelectRoot ? (
                <button
                  type="button"
                  onClick={() => onSelectRoot(item)}
                  className="max-w-36 truncate text-left font-medium text-foreground hover:text-primary focus-visible:underline focus-visible:outline-none"
                  title={item.label}
                >
                  {item.label}
                </button>
              ) : (
                <span
                  className="max-w-36 truncate font-medium"
                  title={item.label}
                >
                  {item.label}
                </span>
              )}
              {!item.isPrimary ? (
                <button
                  type="button"
                  aria-label={`Remove ${item.label} from map`}
                  onClick={() => onRemoveRoot(item)}
                  className="ml-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  <XIcon className="size-2.5" aria-hidden />
                </button>
              ) : null}
            </div>
          ))}
        </div>
      ) : !pickerOpen ? (
        <Button
          variant="outline"
          size="sm"
          mobileSize="compact"
          onClick={() => setPickerOpen(true)}
          className="w-full justify-start gap-1.5 text-xs text-muted-foreground"
        >
          <PlusIcon className="size-3.5" aria-hidden />
          <span>Add record to map</span>
        </Button>
      ) : null}
    </section>
  );
}

function DepthAndViewSection({
  depth,
  onDepthChange,
  viewMode,
  onViewModeChange,
}: {
  depth: 1 | 2 | 3 | 4;
  onDepthChange: (depth: 1 | 2 | 3 | 4) => void;
  viewMode: GraphViewMode;
  onViewModeChange: (mode: GraphViewMode) => void;
}) {
  return (
    <section aria-label="Depth and view mode" className="space-y-2.5">
      <div className="space-y-1.5">
        <div className="flex items-center justify-between text-2xs">
          <span className="font-medium tracking-wide text-muted-foreground uppercase">
            Depth
          </span>
          <span className="text-muted-foreground tabular-nums">
            {countLabel(depth, "link")}
          </span>
        </div>
        <fieldset
          aria-label="Relationship depth"
          className="m-0 grid grid-cols-4 gap-1 rounded-md border-0 bg-muted p-0.5"
        >
          {DEPTH_CHOICES.map((level) => {
            const active = depth === level;
            return (
              <button
                key={level}
                type="button"
                aria-pressed={active}
                aria-label={countLabel(level, "link")}
                onClick={() => onDepthChange(level)}
                className={cn(
                  "h-6 rounded-sm text-xs font-medium tabular-nums transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                  active
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {level}
              </button>
            );
          })}
        </fieldset>
      </div>

      <fieldset
        aria-label="View mode"
        className="m-0 grid grid-cols-2 gap-1 rounded-md border-0 bg-muted p-0.5"
      >
        <button
          type="button"
          aria-pressed={viewMode === "map"}
          onClick={() => onViewModeChange("map")}
          className={cn(
            "inline-flex h-7 items-center justify-center gap-1.5 rounded-sm px-2 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
            viewMode === "map"
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <GraphIcon className="size-3.5" aria-hidden />
          <span>Map</span>
        </button>
        <button
          type="button"
          aria-pressed={viewMode === "list"}
          onClick={() => onViewModeChange("list")}
          className={cn(
            "inline-flex h-7 items-center justify-center gap-1.5 rounded-sm px-2 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
            viewMode === "list"
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <ListBulletsIcon className="size-3.5" aria-hidden />
          <span>Paths list</span>
        </button>
      </fieldset>
    </section>
  );
}

function EntityTypesFilterSection({
  entityTypes,
  hiddenEntityKinds,
  onToggleEntityKind,
  onIsolateEntityKind,
  onResetEntityKinds,
}: {
  entityTypes: ReadonlyArray<{ entityKind: Entity; count: number }>;
  hiddenEntityKinds: ReadonlySet<Entity>;
  onToggleEntityKind: (entityKind: Entity) => void;
  onIsolateEntityKind?: (entityKind: Entity) => void;
  onResetEntityKinds: () => void;
}) {
  if (entityTypes.length === 0) return null;
  const hasHidden = hiddenEntityKinds.size > 0;

  return (
    <section aria-label="Filter by entity type" className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">
          Entity types
        </span>
        {hasHidden ? (
          <Button
            variant="ghost"
            size="xs"
            mobileSize="compact"
            onClick={onResetEntityKinds}
            className="h-5 px-1.5 text-2xs text-primary"
          >
            All
          </Button>
        ) : null}
      </div>
      <div className="space-y-0.5">
        {entityTypes.map(({ entityKind, count }) => {
          const visible = !hiddenEntityKinds.has(entityKind);
          const label = entityLabel(entityKind);
          return (
            <div
              key={entityKind}
              className="group/filter-row flex items-center gap-1"
            >
              <button
                type="button"
                aria-pressed={visible}
                onClick={(event) => {
                  if ((event.altKey || event.shiftKey) && onIsolateEntityKind) {
                    onIsolateEntityKind(entityKind);
                  } else {
                    onToggleEntityKind(entityKind);
                  }
                }}
                className={cn(
                  "flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1 text-left text-xs transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                  visible
                    ? "text-foreground"
                    : "text-muted-foreground opacity-55",
                )}
              >
                <EntityIcon entity={entityKind} className="size-3.5 shrink-0" />
                <span
                  className={cn(
                    "min-w-0 flex-1 truncate",
                    !visible && "line-through",
                  )}
                >
                  {label}
                </span>
                <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                  {formatCount(count)}
                </span>
              </button>
              {onIsolateEntityKind && entityTypes.length > 1 ? (
                <button
                  type="button"
                  aria-label={`Isolate ${label}`}
                  onClick={() => onIsolateEntityKind(entityKind)}
                  className="rounded-sm px-1 py-0.5 text-2xs font-medium text-muted-foreground opacity-0 transition-opacity group-hover/filter-row:opacity-100 hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  Only
                </button>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function RelationshipTypesFilterSection({
  relationshipTypes,
  hiddenRelationshipTypes,
  onToggleRelationshipType,
  onResetRelationshipTypes,
}: {
  relationshipTypes: readonly GraphRelationshipTypeStat[];
  hiddenRelationshipTypes: ReadonlySet<string>;
  onToggleRelationshipType: (relationshipKey: string) => void;
  onResetRelationshipTypes: () => void;
}) {
  if (relationshipTypes.length === 0) return null;
  const hasHidden = hiddenRelationshipTypes.size > 0;

  return (
    <section aria-label="Filter by relationship type" className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">
          Relationships
        </span>
        {hasHidden ? (
          <Button
            variant="ghost"
            size="xs"
            mobileSize="compact"
            onClick={onResetRelationshipTypes}
            className="h-5 px-1.5 text-2xs text-primary"
          >
            All
          </Button>
        ) : null}
      </div>
      <div className="flex flex-wrap gap-1">
        {relationshipTypes.map((rel) => {
          const visible = !hiddenRelationshipTypes.has(rel.key);
          return (
            <button
              key={rel.key}
              type="button"
              aria-pressed={visible}
              onClick={() => onToggleRelationshipType(rel.key)}
              className={cn(
                "inline-flex max-w-full items-center gap-1 rounded-md border px-2 py-0.5 text-2xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                visible
                  ? "border-border bg-background text-foreground hover:bg-muted"
                  : "border-transparent bg-muted/40 text-muted-foreground line-through opacity-60 hover:opacity-90",
              )}
            >
              <span className="truncate">{rel.label}</span>
              <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                {formatCount(rel.count)}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

function SubgraphRollupFooter({
  rollup,
  loadedNodeCount,
}: {
  rollup: GraphSubgraphRollup;
  loadedNodeCount?: number;
}) {
  const hasMetricsRow = rollup.spendTotal > 0 || rollup.warningCount > 0;

  return (
    <footer
      aria-label="Map summary"
      className="shrink-0 space-y-1.5 border-t border-border bg-muted/30 px-3 py-2.5"
    >
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-2xs text-muted-foreground tabular-nums">
        <span>{formatCount(rollup.nodeCount)} visible</span>
        {loadedNodeCount !== undefined && loadedNodeCount > rollup.nodeCount ? (
          <>
            <span aria-hidden>·</span>
            <span>{formatCount(loadedNodeCount)} loaded</span>
          </>
        ) : null}
        <span aria-hidden>·</span>
        <span>{countLabel(rollup.edgeCount, "connection")}</span>
      </div>

      {hasMetricsRow ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {rollup.spendTotal > 0 ? (
            <Badge
              variant="secondary"
              size="sm"
              className="gap-1 font-mono tabular-nums"
            >
              <CurrencyDollarIcon className="size-3" aria-hidden />
              <span>{formatCurrency(rollup.spendTotal)}</span>
            </Badge>
          ) : null}
          {rollup.warningCount > 0 ? (
            <Badge variant="warning" size="sm" className="gap-1 tabular-nums">
              <WarningCircleIcon className="size-3" aria-hidden />
              <span>{countLabel(rollup.warningCount, "warning")}</span>
            </Badge>
          ) : null}
        </div>
      ) : null}
    </footer>
  );
}

/** Flowly-inspired collapsible left rail with spotlight search, pinboard, filters, and rollup metrics. */
export function GraphLeftRail({
  open,
  onToggleOpen,
  searchQuery,
  onSearchQueryChange,
  searchMatchCount,
  activeMatchIndex,
  onPrevMatch,
  onNextMatch,
  searchInputRef,
  pinnedRoots,
  onAddRoot,
  onRemoveRoot,
  onSelectRoot,
  depth,
  onDepthChange,
  viewMode,
  onViewModeChange,
  entityTypes,
  hiddenEntityKinds,
  onToggleEntityKind,
  onIsolateEntityKind,
  onResetEntityKinds,
  relationshipTypes,
  hiddenRelationshipTypes,
  onToggleRelationshipType,
  onResetRelationshipTypes,
  rollup,
  loadedNodeCount,
  className,
}: GraphLeftRailProps) {
  return (
    <div className={cn("relative flex h-full shrink-0", className)}>
      <aside
        aria-label="Map controls"
        aria-hidden={!open}
        inert={!open ? true : undefined}
        className={cn(
          "flex h-full flex-col overflow-hidden bg-card/95 backdrop-blur-sm transition-[width] duration-200 ease-linear",
          open ? "w-64 border-r border-border" : "w-0",
        )}
      >
        <div className="flex h-full w-64 flex-col">
          <SpotlightSearchSection
            searchQuery={searchQuery}
            onSearchQueryChange={onSearchQueryChange}
            searchMatchCount={searchMatchCount}
            activeMatchIndex={activeMatchIndex}
            onPrevMatch={onPrevMatch}
            onNextMatch={onNextMatch}
            searchInputRef={searchInputRef}
          />

          <div className="flex-1 space-y-4 overflow-y-auto px-3 py-3">
            <MultiRootPinboardSection
              pinnedRoots={pinnedRoots}
              onAddRoot={onAddRoot}
              onRemoveRoot={onRemoveRoot}
              onSelectRoot={onSelectRoot}
            />

            <Separator />

            <DepthAndViewSection
              depth={depth}
              onDepthChange={onDepthChange}
              viewMode={viewMode}
              onViewModeChange={onViewModeChange}
            />

            {entityTypes.length > 0 ? (
              <>
                <Separator />
                <EntityTypesFilterSection
                  entityTypes={entityTypes}
                  hiddenEntityKinds={hiddenEntityKinds}
                  onToggleEntityKind={onToggleEntityKind}
                  onIsolateEntityKind={onIsolateEntityKind}
                  onResetEntityKinds={onResetEntityKinds}
                />
              </>
            ) : null}

            {relationshipTypes.length > 0 ? (
              <>
                <Separator />
                <RelationshipTypesFilterSection
                  relationshipTypes={relationshipTypes}
                  hiddenRelationshipTypes={hiddenRelationshipTypes}
                  onToggleRelationshipType={onToggleRelationshipType}
                  onResetRelationshipTypes={onResetRelationshipTypes}
                />
              </>
            ) : null}
          </div>

          <SubgraphRollupFooter
            rollup={rollup}
            loadedNodeCount={loadedNodeCount}
          />
        </div>
      </aside>

      <LazyTooltip
        side="right"
        content={open ? "Collapse sidebar" : "Expand sidebar"}
      >
        <button
          type="button"
          onClick={onToggleOpen}
          aria-expanded={open}
          aria-label={open ? "Collapse map sidebar" : "Expand map sidebar"}
          className="absolute top-1/2 -right-3.5 z-20 flex h-12 w-3.5 -translate-y-1/2 items-center justify-center rounded-r-md border border-l-0 border-border bg-card text-muted-foreground shadow-xs transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          {open ? (
            <CaretLeftIcon className="size-3" aria-hidden />
          ) : (
            <CaretRightIcon className="size-3" aria-hidden />
          )}
        </button>
      </LazyTooltip>
    </div>
  );
}
