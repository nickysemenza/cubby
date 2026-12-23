import {
  PURCHASE_REPAIR_CONTEXT_ACTION,
  PURCHASE_REPAIR_IMAGE_ACTION,
  PURCHASE_REPAIR_PRODUCTS_ACTION,
  PURCHASE_REPAIR_RECEIPT_ACTION,
  PURCHASE_REPAIR_SHOP_ACTION,
  PURCHASE_REPAIR_WRITES,
} from "@cubby/schemas/import-run-agent";
import {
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

/** Only the host transport accepts a seed request. Keep it out of model discovery. */
export function purchaseRepairReadBinding(
  binding: McpToolBindings[string],
  surface: "discovery" | "transport" = "discovery",
): McpToolBindings[string] {
  const actions: Record<string, McpToolBindings[string]["actions"][string]> =
    {};
  for (const [name, input] of [
    [
      PURCHASE_REPAIR_CONTEXT_ACTION,
      surface === "transport" ? repairContextRequest : repairContextSelection,
    ],
    [PURCHASE_REPAIR_IMAGE_ACTION, repairImageRequest],
    [PURCHASE_REPAIR_SHOP_ACTION, repairShopRequest],
    [PURCHASE_REPAIR_RECEIPT_ACTION, repairReceiptRequest],
    [PURCHASE_REPAIR_PRODUCTS_ACTION, searchRepairProductCandidatesInput],
  ] as const) {
    const action = binding.actions[name];
    if (
      action?.kind !== "query" ||
      action.spec.destructive ||
      (action.spec.openWorld && name !== PURCHASE_REPAIR_SHOP_ACTION) ||
      action.spec.modelBacked
    )
      continue;
    actions[name] = {
      ...action,
      spec: {
        ...action.spec,
        input,
        description:
          name === PURCHASE_REPAIR_SHOP_ACTION ||
          name === PURCHASE_REPAIR_IMAGE_ACTION
            ? action.spec.description
            : name === PURCHASE_REPAIR_CONTEXT_ACTION
              ? "Read the current repair Run’s saved evidence. " +
                REPAIR_EVIDENCE_GUIDANCE
              : name === PURCHASE_REPAIR_RECEIPT_ACTION
                ? REPAIR_RECEIPT_GUIDANCE
                : "Match receipt items against existing Products and check SKU collisions using this Run’s vendor.",
      },
    };
  }
  return {
    readOnly: true,
    destructive: false,
    openWorld: Boolean(actions[PURCHASE_REPAIR_SHOP_ACTION]),
    actions,
  };
}

const repairWriteRequests = {
  itemize_purchase: itemizePurchaseRequest,
  fill_from_billing: fillFromBillingRequest,
  save_order_page: saveOrderPageRequest,
  link_products: linkProductsRequest,
  save_product_cover: saveProductCoverRequest,
};
/** What the public descriptions say to members only. */
const forMembers =
  /Members supply runId\. Delegated repairs omit it\. | (?:The|Each) receipt can be undone with undo_repair_write\./gu;

/** The writes a private repair Run is offered, without the member's runId. */
export function purchaseRepairWriteBinding(
  binding: McpToolBindings[string],
): McpToolBindings[string] {
  const actions: Record<string, McpToolBindings[string]["actions"][string]> =
    {};
  for (const name of PURCHASE_REPAIR_WRITES) {
    const action = binding.actions[name];
    if (action?.kind !== "mutation" || action.spec.openWorld)
      throw new Error("A private repair write is missing from Cubby MCP");
    actions[name] = {
      ...action,
      spec: {
        ...action.spec,
        input: repairWriteRequests[name],
        description: action.spec.description.replaceAll(forMembers, ""),
      },
    };
  }
  return { readOnly: false, destructive: false, openWorld: false, actions };
}
