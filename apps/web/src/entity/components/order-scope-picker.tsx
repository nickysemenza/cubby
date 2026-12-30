import {
  ORDER_SCOPE_LABELS,
  ORDER_SCOPES,
  type OrderScope,
} from "@cubby/schemas/values/filter";

import { Picker } from "~/ui/forms/picker";

const ITEMS = ORDER_SCOPES.map((id) => ({
  id,
  name: ORDER_SCOPE_LABELS[id],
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
    <Picker<OrderScope>
      mode="segmented"
      label="Whose orders"
      items={ITEMS}
      value={{ id: value, name: ORDER_SCOPE_LABELS[value] }}
      setValue={(next) => {
        if (next) onValueChange(next.id);
      }}
    />
  );
}
