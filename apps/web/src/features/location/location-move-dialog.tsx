import type { LocationShortcode } from "@cubby/schemas/identifiers";

import { EntityReferencePicker } from "~/entity/picker/entity-reference-picker";
import type { ComboboxItem } from "~/ui/combobox/combobox-types";

/** A disabled-reason resolver that refuses every location in `sources`. */
export const refuseSourceLocations =
  (sources: readonly LocationShortcode[]) =>
  (locationId: LocationShortcode): string | null =>
    sources.includes(locationId) ? "Already the current location" : null;

/**
 * The one location combobox for move destinations: locations `disabledReason`
 * refuses stay visible in an "Unavailable" group with the reason.
 */
export function LocationDestinationPicker({
  label,
  value,
  setValue,
  disabledReason,
}: {
  label: string;
  value: ComboboxItem<LocationShortcode> | null;
  setValue: (item: ComboboxItem<LocationShortcode> | null) => void;
  disabledReason: (locationId: LocationShortcode) => string | null;
}) {
  return (
    <EntityReferencePicker
      entity="location"
      label={label}
      mapItems={(items) =>
        items.map((item) => {
          const reason = disabledReason(item.id);
          return reason === null
            ? item
            : {
                ...item,
                presentation: {
                  ...item.presentation,
                  group: { id: "unavailable", label: "Unavailable", order: 99 },
                  disabledReason: reason,
                },
              };
        })
      }
      value={value}
      setValue={setValue}
    />
  );
}
