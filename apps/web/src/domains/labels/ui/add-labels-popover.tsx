import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  locationShortcode,
  productShortcode,
  type LocationShortcode,
} from "@cubby/schemas/identifiers";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQueryClient } from "@tanstack/react-query";
import { uniq } from "es-toolkit";
import { Suspense, useState } from "react";
import { toast } from "sonner";

import { entityDetailFor } from "~/entity/entity-detail";
import { Picker } from "~/entity/picker/picker";
import { useEntityListSource } from "~/entity/picker/with-search-hook";
import { typeSupportsQrCode } from "~/entity/presentation/location-type-theme";
import type { ComboboxItem } from "~/ui/forms/combobox-types";
import { AddIcon } from "~/ui/icons/add.gen";
import { PeopleIcon } from "~/ui/icons/people.gen";
import { Button } from "~/ui/primitives/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/ui/primitives/popover";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

/**
 * Products have individual labels. Only locations can expand to children.
 */
export function AddLabelsPopover({
  codes,
  onCodesChange,
}: {
  codes: string | undefined;
  onCodesChange: (newCodes: string) => void;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<ComboboxItem | null>(null);
  // Selection survives closing the search list and clearing its query.
  const locationId = locationShortcode.safeParse(selected?.id);
  const location =
    selected && locationId.success
      ? { id: locationId.data, name: selected.name }
      : null;
  const product = productShortcode.safeParse(selected?.id);

  function mergeCodes(newShortcodes: string[]) {
    const existing =
      codes
        ?.split(",")
        .map((c) => c.trim())
        .filter((c) => c.length > 0) ?? [];
    const merged = uniq([...existing, ...newShortcodes]);
    onCodesChange(merged.join(","));
  }

  async function handleAddSingle(location: {
    id: LocationShortcode;
    name: string;
  }) {
    const full = await queryClient.fetchQuery(
      entityDetailFor("location").queryOptions(location.id),
    );
    if (!full) {
      toast.warning(`${location.name} no longer exists`);
      return;
    }
    if (!typeSupportsQrCode(fieldValueOf(full.fields.type))) {
      toast.warning(
        `${location.name} is a ${fieldValueOf(full.fields.type)} and doesn't support QR labels`,
      );
      return;
    }
    mergeCodes([location.id]);
    toast.success(`Added ${location.name}`);
  }

  async function handleAddChildren(location: {
    id: LocationShortcode;
    name: string;
  }) {
    const full = await queryClient.fetchQuery(
      entityDetailFor("location").queryOptions(location.id),
    );
    if (!full) {
      toast.warning(`${location.name} no longer exists`);
      return;
    }
    const children = full.children ?? [];
    const eligible = children.filter((c) =>
      typeSupportsQrCode(fieldValueOf(c.fields.type)),
    );

    if (eligible.length === 0) {
      toast.warning(
        `No QR-eligible children found in ${location.name} (rooms/areas are excluded)`,
      );
      return;
    }

    const skipped = children.length - eligible.length;
    mergeCodes(eligible.map((c) => c.id));
    toast.success(
      `Added ${countLabel(eligible.length, "label")} from ${location.name}` +
        (skipped > 0 ? ` (skipped ${skipped} without QR support)` : ""),
    );
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setSelected(null);
      }}
    >
      <PopoverTrigger
        render={
          <Button variant="outline" size="sm">
            <AddIcon className="mr-2 size-4" />
            Add
          </Button>
        }
      />
      <PopoverContent
        align="start"
        aria-label="Add labels"
        className="w-[calc(100vw-1rem)] sm:w-96"
      >
        <Stack gap="sm">
          {open && (
            <Suspense fallback={<span>Loading locations and products…</span>}>
              <LabelPicker selected={selected} setSelected={setSelected} />
            </Suspense>
          )}
          {selected && (
            <Row gap="sm" justify="end">
              {location && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void handleAddChildren(location)}
                >
                  <PeopleIcon className="size-4" />
                  Add children
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                disabled={!location && !product.success}
                onClick={() => {
                  if (location) void handleAddSingle(location);
                  else if (product.success) {
                    mergeCodes([product.data]);
                    toast.success(`Added ${selected.name}`);
                  }
                }}
              >
                Add {selected.name}
              </Button>
            </Row>
          )}
        </Stack>
      </PopoverContent>
    </Popover>
  );
}

function LabelPicker({
  selected,
  setSelected,
}: {
  selected: ComboboxItem | null;
  setSelected: (value: ComboboxItem | null) => void;
}) {
  const locations = useEntityListSource("location");
  const products = useEntityListSource("product");
  return (
    <Picker
      label="Location or product"
      placeholder="Search locations and products…"
      items={[
        ...locations.items.map((item) => ({
          ...item,
          presentation: {
            ...item.presentation,
            group: { id: "location", label: "Locations", order: 0 },
          },
        })),
        ...products.items.map((item) => ({
          ...item,
          presentation: {
            ...item.presentation,
            group: { id: "product", label: "Products", order: 1 },
          },
        })),
      ]}
      onOpenChange={(next) => {
        locations.onOpenChange(next);
        products.onOpenChange(next);
      }}
      onSearchChange={(query) => {
        locations.onSearchChange(query);
        products.onSearchChange(query);
      }}
      isLoading={locations.isLoading || products.isLoading}
      hasNextPage={locations.hasNextPage || products.hasNextPage}
      isFetchingNextPage={
        locations.isFetchingNextPage || products.isFetchingNextPage
      }
      onLoadMore={() => {
        locations.onLoadMore?.();
        products.onLoadMore?.();
      }}
      error={locations.error ?? products.error}
      onRetry={() => {
        if (locations.error) locations.onRetry?.();
        if (products.error) products.onRetry?.();
      }}
      openOnMount
      value={selected}
      setValue={setSelected}
    />
  );
}
