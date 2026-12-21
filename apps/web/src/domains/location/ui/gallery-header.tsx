import { type LocationType, locationType } from "@cubby/schemas/location";

import { Picker } from "~/entity/picker/picker";
import { locationTypeOptionsWithTheme } from "~/entity/presentation/location-icons";
import { SearchField } from "~/ui/forms/search-field";
import { Button } from "~/ui/primitives/button";
import { Row } from "~/ui/surfaces/row";

export type EmptyFilter = "all" | "withItems" | "empty";

const TYPE_OPTIONS = [
  { value: "all", label: "All types" },
  ...locationTypeOptionsWithTheme,
];
const STATUS_OPTIONS = [
  { value: "all", label: "All contents" },
  { value: "withItems", label: "With items" },
  { value: "empty", label: "Empty" },
];

export function GalleryHeader({
  query,
  onQueryChange,
  type,
  onTypeChange,
  status,
  onStatusChange,
  onClear,
}: {
  query: string;
  onQueryChange: (query: string) => void;
  type: LocationType | null;
  onTypeChange: (type: LocationType | null) => void;
  status: EmptyFilter;
  onStatusChange: (status: EmptyFilter) => void;
  onClear: () => void;
}) {
  const filtered = Boolean(query || type || status !== "all");
  return (
    <>
      <Row align="center" gap="sm" wrap className="border-b border-border py-1">
        <SearchField
          label="Find a location or item"
          value={query}
          onChange={onQueryChange}
          className="basis-full sm:w-72 sm:basis-auto"
        />
        <Picker
          mode="choose"
          label="Location type"
          options={TYPE_OPTIONS}
          value={type ?? "all"}
          onValueChange={(value) =>
            onTypeChange(
              value === "all"
                ? null
                : (locationType.safeParse(value).data ?? null),
            )
          }
          className="flex-1 sm:w-32 sm:flex-none"
        />
        <Picker
          mode="choose"
          label="Location status"
          options={STATUS_OPTIONS}
          value={status}
          onValueChange={(value) =>
            onStatusChange(
              value === "withItems" || value === "empty" ? value : "all",
            )
          }
          className="flex-1 sm:w-40 sm:flex-none"
        />
        {filtered && (
          <Button variant="ghost" size="sm" onClick={onClear}>
            Clear filters
          </Button>
        )}
      </Row>
    </>
  );
}
