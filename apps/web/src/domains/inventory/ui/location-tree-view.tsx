import type { LocationTreeNode } from "@cubby/schemas/location";
import { useId, useMemo, useState } from "react";

import {
  filterLocationTree,
  indexLocations,
} from "~/domains/location/ui/location-browser-model";
import { LocationOutline } from "~/domains/location/ui/location-outline";
import { useLocationTree } from "~/entity/hooks/use-location-tree";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { toggleInSet } from "~/lib/toggle-in-set";
import { Visualization, visualizationState } from "~/ui/data-ink/visualization";
import { SearchField } from "~/ui/forms/search-field";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Label } from "~/ui/primitives/label";
import { Row } from "~/ui/surfaces/row";

function LocationTree({ data }: { data: LocationTreeNode[] }) {
  const inventoryId = useId();
  const [query, setQuery] = useState("");
  const [showInventory, setShowInventory] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(
    () => indexLocations(data).initiallyExpanded,
  );
  const [openContents, setOpenContents] = useState<Set<string>>(
    () => new Set(),
  );
  const index = useMemo(() => indexLocations(data), [data]);
  const filtered = useMemo(
    () => filterLocationTree(data, { query, includeInventory: showInventory }),
    [data, query, showInventory],
  );
  const searchIndex = useMemo(
    () => indexLocations(filtered.locations),
    [filtered.locations],
  );
  const searching = Boolean(query.trim());
  const toggle = (id: string) =>
    setExpanded((current) => toggleInSet(current, id));
  const toggleContents = (id: string) => {
    setOpenContents((current) => toggleInSet(current, id));
    setExpanded((current) => new Set([...current, id]));
  };

  return (
    <div className="min-w-0 border-y border-border">
      <Row align="center" gap="sm" wrap className="border-b border-border py-1">
        <SearchField
          label={
            showInventory
              ? "Find a location or inventory item"
              : "Find a location"
          }
          placeholder={
            showInventory ? "Find a location or item" : "Find a location"
          }
          value={query}
          onChange={setQuery}
          className="flex-1"
        />
        <Label
          htmlFor={inventoryId}
          className="min-h-11 cursor-pointer sm:min-h-7"
        >
          <Checkbox
            id={inventoryId}
            checked={showInventory}
            onCheckedChange={(checked) => setShowInventory(checked)}
          />
          Show inventory
        </Label>
        <Button
          variant="ghost"
          size="sm"
          disabled={searching}
          onClick={() => setExpanded(new Set(index.branchIds))}
        >
          Expand all
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={searching}
          onClick={() => setExpanded(new Set())}
        >
          Collapse all
        </Button>
        <span
          aria-live="polite"
          className="pr-2 text-2xs text-muted-foreground tabular-nums"
        >
          {searching ? `${searchIndex.byId.size} of ` : ""}
          {index.byId.size} locations
        </span>
      </Row>
      {filtered.locations.length ? (
        <LocationOutline
          locations={filtered.locations}
          expandedIds={searching ? searchIndex.branchIds : expanded}
          onToggle={toggle}
          query={query}
          showInventory={showInventory}
          openContents={openContents}
          onToggleContents={toggleContents}
          label="Household locations"
        />
      ) : (
        <EmptyState
          size="inline"
          className="px-2 py-6"
          description={
            searching
              ? "Try a shorter name or clear the search."
              : "Create a location to start the household tree."
          }
          action={
            searching ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setQuery("")}
              >
                Clear search
              </Button>
            ) : undefined
          }
        >
          {searching ? "No matching locations" : "No locations yet"}
        </EmptyState>
      )}
    </div>
  );
}

const LocationTreeView = () => {
  const hydrated = useHydrated();
  const locations = useLocationTree();
  const state = visualizationState({
    data: locations.data,
    isLoading: locations.isLoading,
    error: hydrated ? locations.error : null,
    empty: locations.data?.length === 0,
    onRetry: () => void locations.refetch(),
  });
  return (
    <Visualization
      state={state}
      title="Tree View"
      message="No locations to display."
    >
      {locations.data && <LocationTree data={locations.data} />}
    </Visualization>
  );
};
export default LocationTreeView;
