import {
  INVESTIGATION_MAIL_SEARCH,
  INVESTIGATION_MAIL_ACQUIRE,
  PRIVATE_REPAIR_READ_ACTIONS,
  PRIVATE_REPAIR_WRITES,
  PURCHASE_REPAIR_CONTEXT_ACTION,
  PURCHASE_REPAIR_IMAGE_ACTION,
  PURCHASE_REPAIR_PRODUCTS_ACTION,
  PURCHASE_REPAIR_READ_ACTIONS,
  PURCHASE_REPAIR_RECEIPT_ACTION,
  PURCHASE_REPAIR_SHOP_ACTION,
  PURCHASE_REPAIR_WRITES,
} from "@cubby/schemas/import-run-agent";
import {
  investigationMailAcquireInput,
  type ReceiptImportTool,
  receiptImportActions,
  REPAIR_EVIDENCE_GUIDANCE,
  REPAIR_RECEIPT_GUIDANCE,
  repairContextRequest,
  repairReceiptRequest,
  repairImageRequest,
  repairShopRequest,
  repairContextSelection,
  searchRepairProductCandidatesInput,
} from "@cubby/schemas/purchase-agent-services";
import { itemizePurchaseRequest } from "@cubby/schemas/purchase-itemization";
import {
  linkProductsRequest,
  fillFromBillingRequest,
  saveOrderPageRequest,
  saveProductCoverRequest,
} from "@cubby/schemas/repair-writes";

import type { McpToolBindings } from "./tools/tool-registration";

type Binding = McpToolBindings[string];
type Action = Binding["actions"][string];

const repairReadOverrides: Readonly<
  Record<string, Partial<Pick<Action["spec"], "input" | "description">>>
> = {
  [PURCHASE_REPAIR_CONTEXT_ACTION]: {
    input: repairContextSelection,
    description:
      "Read the current repair Run’s saved evidence. " +
      REPAIR_EVIDENCE_GUIDANCE,
  },
  [PURCHASE_REPAIR_IMAGE_ACTION]: { input: repairImageRequest },
  [PURCHASE_REPAIR_SHOP_ACTION]: { input: repairShopRequest },
  [PURCHASE_REPAIR_RECEIPT_ACTION]: {
    input: repairReceiptRequest,
    description: REPAIR_RECEIPT_GUIDANCE,
  },
  [PURCHASE_REPAIR_PRODUCTS_ACTION]: {
    input: searchRepairProductCandidatesInput,
    description:
      "Match receipt items against existing Products and check SKU collisions using this Run’s vendor.",
  },
};

/** Only the host transport accepts a seed request. Keep it out of model discovery. */
export function purchaseRepairReadBinding(
  binding: Binding,
  surface: "discovery" | "investigation" | "transport" = "discovery",
): Binding {
  const actions: Record<string, Action> = {};
  const allowed =
    surface === "discovery"
      ? PURCHASE_REPAIR_READ_ACTIONS
      : PRIVATE_REPAIR_READ_ACTIONS;
  for (const name of allowed) {
    const action = binding.actions[name];
    if (
      action?.kind !== "query" ||
      action.spec.destructive ||
      (action.spec.openWorld &&
        name !== PURCHASE_REPAIR_SHOP_ACTION &&
        name !== INVESTIGATION_MAIL_SEARCH) ||
      action.spec.modelBacked
    )
      continue;
    actions[name] = {
      ...action,
      spec: {
        ...action.spec,
        ...repairReadOverrides[name],
        ...(name === PURCHASE_REPAIR_CONTEXT_ACTION &&
          surface === "transport" && { input: repairContextRequest }),
      },
    };
  }
  return {
    readOnly: true,
    destructive: false,
    openWorld: Object.values(actions).some(({ spec }) => spec.openWorld),
    actions,
  };
}

const repairWriteRequests = {
  itemize_purchase: itemizePurchaseRequest,
  fill_from_billing: fillFromBillingRequest,
  save_order_page: saveOrderPageRequest,
  link_products: linkProductsRequest,
  save_product_cover: saveProductCoverRequest,
  [INVESTIGATION_MAIL_ACQUIRE]: investigationMailAcquireInput,
};
/** What the public descriptions say to members only. */
const forMembers =
  /Members supply runId\. Delegated repairs omit it\. | (?:The|Each) receipt can be undone with undo_repair_write\./gu;

/** The writes a private repair Run is offered, without the member's runId. */
export function purchaseRepairWriteBinding(
  binding: Binding,
  surface: "discovery" | "investigation" | "transport" = "discovery",
): Binding {
  const actions: Record<string, Action> = {};
  const allowed =
    surface === "discovery" ? PURCHASE_REPAIR_WRITES : PRIVATE_REPAIR_WRITES;
  for (const name of allowed) {
    const action = binding.actions[name];
    if (
      action?.kind !== "mutation" ||
      (action.spec.openWorld && name !== INVESTIGATION_MAIL_ACQUIRE)
    )
      throw new Error("A private repair write is missing from Cubby MCP");
    actions[name] = {
      ...action,
      spec: {
        ...action.spec,
        ...(name !== INVESTIGATION_MAIL_ACQUIRE || surface !== "transport"
          ? { input: repairWriteRequests[name] }
          : {}),
        description: action.spec.description.replaceAll(forMembers, ""),
      },
    };
  }
  return {
    readOnly: false,
    destructive: false,
    openWorld: Object.values(actions).some(({ spec }) => spec.openWorld),
    actions,
  };
}

export function receiptImportBinding(
  name: ReceiptImportTool,
  binding: Binding,
): Binding {
  return {
    ...binding,
    actions: Object.fromEntries(
      Object.entries(binding.actions).filter(([action]) =>
        receiptImportActions[name].some((allowed) => allowed === action),
      ),
    ),
  };
}
