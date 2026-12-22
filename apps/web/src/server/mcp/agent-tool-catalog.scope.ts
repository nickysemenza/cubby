import {
  PURCHASE_REPAIR_CONTEXT_ACTION,
  PURCHASE_REPAIR_IMAGE_ACTION,
  PURCHASE_REPAIR_ITEMIZE_ACTION,
  PURCHASE_REPAIR_PRODUCTS_ACTION,
  PURCHASE_REPAIR_RECEIPT_ACTION,
  PURCHASE_REPAIR_SHOP_ACTION,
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

/** The one write a private repair Run is offered, without the member's runId. */
export function purchaseRepairWriteBinding(
  binding: McpToolBindings[string],
): McpToolBindings[string] {
  const action = binding.actions[PURCHASE_REPAIR_ITEMIZE_ACTION];
  if (action?.kind !== "mutation" || action.spec.openWorld)
    throw new Error("The private repair write is missing from Cubby MCP");
  return {
    readOnly: false,
    destructive: false,
    openWorld: false,
    actions: {
      [PURCHASE_REPAIR_ITEMIZE_ACTION]: {
        ...action,
        spec: {
          ...action.spec,
          input: itemizePurchaseRequest,
          description:
            "Replace the bank placeholder on this Run's target purchase with the item lines printed on a page this Run already read. Repair mode only. Copy every value as printed. A second reader that never sees your values must read the same order from the stored page. Cubby then matches the order itself. A refusal changes nothing and names a reason and, when known, the field. Fix a misread value under a new requestKey, or leave the gap for the member.",
        },
      },
    },
  };
}
