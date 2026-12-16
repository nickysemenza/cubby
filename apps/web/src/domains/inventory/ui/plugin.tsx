import {
  inventoryShortcode,
  locationShortcode,
  productShortcode,
} from "@cubby/schemas/identifiers";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";

import { headerAction, named } from "~/domains/plugin-helpers";
import { INVENTORY_DIALOG_READ_FIELDS } from "~/entity/actions/action-read-fields";
import { VerbMenuItem } from "~/entity/actions/action-verb-ui";
import {
  defineEntityAction,
  lazyEntityActionModule,
} from "~/entity/actions/entity-action-definition";
import type {
  EntityActionHandles,
  EntityActionResolutionContext,
  EntityActionRow,
} from "~/entity/actions/entity-actions";
import { inventoryDetailFields } from "~/entity/display/detail-field-renderers/inventory";
import { detailEditRequest } from "~/entity/editing/editor-requests";
import {
  EntityEditDialog,
  type EntityEditDialogRequest,
} from "~/entity/editing/entity-edit-dialog";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { implemented } from "~/entity/presentation-coverage";

const inventoryLocation = lazyEntityActionModule(
  () => import("./inventory-location-entity-actions"),
);

const discard = lazyEntityActionModule(
  () => import("./discard-inventory-action"),
);

const singleRow = (rows: readonly EntityActionRow[]) =>
  rows.length === 1 ? rows[0] : undefined;

const adjustableInventory = z.object({
  id: inventoryShortcode,
  product: z.object({ id: productShortcode }),
  location: z.object({ id: locationShortcode }),
});

function useAdjustInventoryAmountAction(): EntityActionHandles {
  const queryClient = useQueryClient();
  const [entry, setEntry] = useState<EntityActionRow | null>(null);
  const stage = (row: EntityActionRow) => {
    const adjustable = adjustableInventory.safeParse(row).success;
    if (adjustable) setEntry(row);
    return adjustable;
  };
  return {
    run: async (rows) => {
      const row = singleRow(rows);
      return { success: row !== undefined && stage(row) };
    },
    availability: ({ rows }: EntityActionResolutionContext) => {
      const row = singleRow(rows);
      return row && adjustableInventory.safeParse(row).success
        ? { status: "available" }
        : { status: "hidden" };
    },
    rowMenuItem: (row) =>
      adjustableInventory.safeParse(row).success ? (
        <VerbMenuItem
          verb="adjustAmount"
          onSelect={(event) => {
            event.stopPropagation();
            stage(row);
          }}
        />
      ) : null,
    dialog: entry !== null && (
      <EntityEditDialog
        open
        onOpenChange={(open) => {
          if (!open) setEntry(null);
        }}
        // SAFETY: `adjustableInventory` proved the nested product and location
        // the inventory request seeds from; the registry validates the rest.
        request={
          detailEditRequest(
            queryClient,
            "inventory",
            entry as never,
            "amount",
          ) as EntityEditDialogRequest<"inventory">
        }
      />
    ),
  };
}

export const inventoryEntityActions = [
  defineEntityAction({
    id: "move-inventory",
    readFields: INVENTORY_DIALOG_READ_FIELDS,
    verb: "moveTo",
    entities: ["inventory"],
    arity: "both",
    surfaces: ["row", "selection", "inspector", "detail"],
    group: "organize",
    priority: 100,
    ...inventoryLocation((m) => m.useMoveInventoryEntityAction),
  }),
  defineEntityAction({
    readFields: INVENTORY_DIALOG_READ_FIELDS,
    verb: "discard",
    entities: ["inventory"],
    arity: "both",
    group: "lifecycle",
    priority: 100,
    preserveSelection: true,
    ...discard((m) => m.useDiscardInventoryAction),
  }),
  defineEntityAction({
    id: "adjust-inventory-amount",
    verb: "adjustAmount",
    entities: ["inventory"],
    arity: "single",
    surfaces: ["row", "inspector", "detail"],
    group: "organize",
    priority: 90,
    use: useAdjustInventoryAmountAction,
  }),
] as const;

export const plugin = defineEntityWebPlugin("inventory")({
  headerAction: headerAction<"inventory">(() =>
    named(
      import("~/entity/display/detail-field-renderers/inventory-expense"),
      "InventoryRecordExpenseAction",
    ),
  ),
  detailFieldRenderers: {
    ownerLedgerPartyId: implemented(inventoryDetailFields.ownerLedgerPartyId),
  },
  entityActions: inventoryEntityActions,
});
