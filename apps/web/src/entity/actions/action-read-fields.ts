import type { Entity } from "@cubby/schemas/entity";

/** Product action availability reads the inherited category family. */
export const PRODUCT_CATEGORY_ACTION_READ_FIELDS = ["categoryFeature"] as const;

/** A Shipment's receipt workflow depends on whether a Purchase is linked. */
export const SHIPMENT_INVESTIGATION_READ_FIELDS = ["purchaseId"] as const;

/** The discard dialog needs current shelf choices even when the Stock column is hidden. */
export const PRODUCT_DISCARD_READ_FIELDS = ["name", "inventoryEntry"] as const;

/** Eligibility is cheap; the editor owns the fresh complete settlement baseline. */
export const EXPENSE_MARK_PURCHASED_READ_FIELDS = [
  "lineKind",
  "future",
] as const;

/** Inventory dialogs need the canonical quantity, shelf and product identity. */
export const INVENTORY_DIALOG_READ_FIELDS = [
  "product",
  "location",
  "amount",
  "locationId",
] as const;

export const EXPENSE_RECEIVE_READ_FIELDS = [
  "name",
  "productId",
  "productName",
] as const;

interface WebListWorkflow {
  actions: readonly string[];
  readFields?: readonly string[];
}

const receiptActions = ["findReceipt", "investigateOnly"] as const;

/** Existing browser workflows offered on an ordinary list page. Contextual
 * commands such as linking an Email from a Purchase section stay with that section. */
export const webListWorkflows: Readonly<
  Partial<Record<Entity, WebListWorkflow>>
> = {
  email: { actions: ["reclassify"] },
  expense: { actions: [...receiptActions, "markPurchased"] },
  financialTransaction: { actions: receiptActions },
  inventory: { actions: ["discard", "adjustAmount"] },
  product: {
    actions: [...receiptActions, "linkArtists", "recordSale"],
    readFields: PRODUCT_CATEGORY_ACTION_READ_FIELDS,
  },
  purchase: { actions: receiptActions },
  recipe: { actions: ["duplicate"] },
  shipment: {
    actions: [...receiptActions, "findPurchase"],
    readFields: SHIPMENT_INVESTIGATION_READ_FIELDS,
  },
  shopOrder: { actions: receiptActions },
  task: { actions: ["createProjectFrom"] },
};
