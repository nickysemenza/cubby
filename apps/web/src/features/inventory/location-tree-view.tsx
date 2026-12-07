import type { LocationTreeNode } from "@cubby/schemas/location";
import { useId, useMemo, useState } from "react";

import { useLocationTree } from "~/entity/hooks/use-location-tree";
import {
  filterLocationTree,
  indexLocations,
} from "~/features/location/location-browser-model";
import { LocationOutline } from "~/features/location/location-outline";
import { SearchField } from "~/ui/forms/search-field";
import { useHydrated } from "~/ui/hooks/use-hydrated";
import { Row } from "~/ui/layout/row";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Label } from "~/ui/primitives/label";
import {
  Visualization,
  visualizationState,
} from "~/ui/visualizations/visualization";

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
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const toggleContents = (id: string) => {
    setOpenContents((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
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
            onCheckedChange={(checked) => setShowInventory(checked === true)}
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
        <div className="px-2 py-6 text-center text-xs text-muted-foreground">
          <p className="font-medium text-foreground">
            {searching ? "No matching locations" : "No locations yet"}
          </p>
          <p className="mt-1">
            {searching
              ? "Try a shorter name or clear the search."
              : "Create a location to start the household tree."}
          </p>
        </div>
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
