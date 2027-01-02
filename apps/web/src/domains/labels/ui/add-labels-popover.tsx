import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  locationShortcode,
  productShortcode,
  type LocationShortcode,
} from "@cubby/schemas/identifiers";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Suspense, useState } from "react";
import { toast } from "sonner";

import { entityDetailFor } from "~/entity/entity-detail";
import { Picker } from "~/entity/picker/picker";
import { useEntityListSource } from "~/entity/picker/with-search-hook";
import { typeSupportsQrCode } from "~/entity/presentation/location-type-theme";
import { formatCount } from "~/lib/number-format";
import type { ComboboxItem } from "~/ui/forms/combobox-types";
import { AddIcon } from "~/ui/icons/add.gen";
import { HierarchyIcon } from "~/ui/icons/hierarchy.gen";
import { Button } from "~/ui/primitives/button";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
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

  function mergeCodes(newShortcodes: readonly string[]) {
    const merged = new Set(
      codes
        ?.split(",")
        .map((code) => code.trim())
        .filter(Boolean),
    );
    const existingCount = merged.size;
    for (const code of newShortcodes) merged.add(code);
    const added = merged.size - existingCount;
    if (added > 0) onCodesChange([...merged].join(","));
    return added;
  }

  function addSingle(id: string, name: string) {
    if (mergeCodes([id]) > 0) {
      toast.success(`Added ${name}`);
      setSelected(null);
    } else {
      toast.info(`${name} is already selected.`);
    }
  }

  const readLocation = useMutation({
    mutationFn: ({
      id,
    }: {
      id: LocationShortcode;
      name: string;
      children: boolean;
    }) => queryClient.fetchQuery(entityDetailFor("location").queryOptions(id)),
    onSuccess: (full, { id, name, children: includeChildren }) => {
      if (!full) {
        toast.warning(`${name} no longer exists`);
        return;
      }
      if (!includeChildren) {
        const type = fieldValueOf(full.fields.type);
        if (!typeSupportsQrCode(type)) {
          toast.warning(`${name} is a ${type} and doesn't support QR labels`);
          return;
        }
        addSingle(id, name);
        return;
      }

      const children = full.children ?? [];
      const eligible = children.filter((child) =>
        typeSupportsQrCode(fieldValueOf(child.fields.type)),
      );
      if (!eligible.length) {
        toast.warning(
          `No QR-eligible children found in ${name} (rooms/areas are excluded)`,
        );
        return;
      }

      const added = mergeCodes(eligible.map((child) => child.id));
      if (!added) {
        toast.info(`All QR-eligible children of ${name} are already selected.`);
        return;
      }
      const skipped = children.length - eligible.length;
      const labelText = countLabel(added, "label", { formatted: true });
      toast.success(
        skipped > 0
          ? `Added ${labelText} from ${name} (skipped ${formatCount(skipped)} without QR support)`
          : `Added ${labelText} from ${name}`,
      );
      setSelected(null);
    },
  });
  const failedRequest = readLocation.isError
    ? readLocation.variables
    : undefined;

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
            <Suspense
              fallback={<LoadingLine label="Loading locations and products…" />}
            >
              <LabelPicker selected={selected} setSelected={setSelected} />
            </Suspense>
          )}
          {failedRequest ? (
            <InlineLoadFailure
              title={
                failedRequest.children
                  ? "loading location children"
                  : "loading location"
              }
              error={readLocation.error}
              live="alert"
              onRetry={() => readLocation.mutate(failedRequest)}
            />
          ) : null}
          {selected && (
            <Row gap="sm" justify="end" wrap className="min-w-0">
              {location && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={readLocation.isPending}
                  onClick={() =>
                    readLocation.mutate({ ...location, children: true })
                  }
                >
                  <HierarchyIcon className="size-4" />
                  Add children
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                className="max-w-full min-w-0"
                title={`Add ${selected.name}`}
                disabled={
                  readLocation.isPending || (!location && !product.success)
                }
                onClick={() => {
                  if (location)
                    readLocation.mutate({ ...location, children: false });
                  else if (product.success)
                    addSingle(product.data, selected.name);
                }}
              >
                <span className="truncate">Add {selected.name}</span>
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
