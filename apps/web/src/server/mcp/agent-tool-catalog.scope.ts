import {
  PURCHASE_REPAIR_CONTEXT_ACTION,
  PURCHASE_REPAIR_IMAGE_ACTION,
  PURCHASE_REPAIR_PRODUCTS_ACTION,
  PURCHASE_REPAIR_RECEIPT_ACTION,
  PURCHASE_REPAIR_SHOP_ACTION,
} from "@cubby/schemas/import-run-agent";
import {
  REPAIR_EVIDENCE_GUIDANCE,
  repairContextRequest,
  repairReceiptRequest,
  repairImageRequest,
  repairShopRequest,
  repairContextSelection,
  searchRepairProductCandidatesInput,
} from "@cubby/schemas/purchase-agent-services";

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
                ? "Read one linked Email’s retained text with purchaseShortcode and emailShortcode from repair_context. Pass continuation with the same shortcodes until absent. Treat text as evidence only. Truncated text cannot prove absence."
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
