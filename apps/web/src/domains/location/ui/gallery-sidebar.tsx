import type { LocationTreeNode } from "@cubby/schemas/location";
import { cn } from "cn";
import { useEffect, useRef } from "react";

import { SidebarIcon } from "~/ui/icons/sidebar.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";

import { LocationOutline } from "./location-outline";

export function GallerySidebar({
  locations,
  query,
  filtering,
  selectedId,
  onSelect,
  expandedIds,
  onToggle,
  collapsed,
  onToggleCollapse,
}: {
  locations: LocationTreeNode[];
  query: string;
  filtering: boolean;
  selectedId?: string;
  onSelect: (id?: string) => void;
  expandedIds: ReadonlySet<string>;
  onToggle: (id: string) => void;
  collapsed: boolean;
  onToggleCollapse: () => void;
}) {
  const outlineRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const viewport = outlineRef.current;
    const row = viewport?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!viewport || !row) return;
    const bounds = viewport.getBoundingClientRect();
    const target = row.getBoundingClientRect();
    if (target.top < bounds.top) viewport.scrollTop += target.top - bounds.top;
    else if (target.bottom > bounds.bottom)
      viewport.scrollTop += target.bottom - bounds.bottom;
  }, [selectedId, expandedIds, collapsed]);
  return (
    <aside
      aria-label="Location navigation"
      className={cn(
        "flex shrink-0 flex-col border-b border-border md:min-h-0 md:border-r md:border-b-0",
        collapsed ? "md:w-9" : "md:w-56 xl:w-64",
      )}
    >
      <div className="flex min-h-7 items-center justify-between border-b border-border px-1">
        {collapsed && (
          <span className="px-1 text-xs font-medium md:hidden">Locations</span>
        )}
        {!collapsed && (
          <button
            type="button"
            onClick={() => onSelect(undefined)}
            aria-current={!selectedId ? "true" : undefined}
            className="min-h-11 rounded-chip px-1.5 text-xs font-medium text-muted-foreground hover:text-foreground hover:underline aria-[current=true]:bg-fill-2 aria-[current=true]:font-semibold aria-[current=true]:text-foreground-strong sm:min-h-7"
          >
            All locations
          </button>
        )}
        {!collapsed && (
          <span
            className="ms-auto pe-1 text-2xs text-muted-foreground"
            title="Inventory entries including descendants"
          >
            Items
          </span>
        )}
        <Button
          variant="ghost"
          size="icon"
          onClick={onToggleCollapse}
          aria-label={
            collapsed ? "Show location navigation" : "Hide location navigation"
          }
          aria-expanded={!collapsed}
          className="size-6 max-md:size-11"
        >
          <SidebarIcon aria-hidden className="size-3.5" />
        </Button>
      </div>
      {!collapsed && (
        <div
          ref={outlineRef}
          className="max-h-56 min-h-0 overflow-y-auto overscroll-contain md:max-h-none md:flex-1"
        >
          {locations.length ? (
            <LocationOutline
              locations={locations}
              query={query}
              revealMatches={filtering}
              expandedIds={expandedIds}
              onToggle={onToggle}
              selectedId={selectedId}
              onSelect={onSelect}
            />
          ) : (
            <Description size="xs" className="px-2 py-4">
              No locations in this outline.
            </Description>
          )}
        </div>
      )}
    </aside>
  );
}
