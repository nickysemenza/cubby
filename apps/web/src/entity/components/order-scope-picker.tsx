import {
  ORDER_SCOPE_LABELS,
  ORDER_SCOPES,
  type OrderScope,
} from "@cubby/schemas/values/filter";

import { Picker } from "~/ui/forms/picker";

const OPTIONS = ORDER_SCOPES.map((value) => ({
  value,
  label: ORDER_SCOPE_LABELS[value],
}));

/** Whose orders a screen shows. Every screen opens on Mine; the choice lasts
 * for the visit, so it is never written to storage. */
export function OrderScopePicker({
  value,
  onValueChange,
}: {
  value: OrderScope;
  onValueChange: (value: OrderScope) => void;
}) {
  return (
    <Picker
      mode="segmented"
      label="Whose orders"
      options={OPTIONS}
      value={value}
      onValueChange={(next) => {
        const scope = ORDER_SCOPES.find((option) => option === next);
        if (scope) onValueChange(scope);
      }}
    />
  );
}
