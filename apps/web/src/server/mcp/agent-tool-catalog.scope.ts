import {
  PURCHASE_REPAIR_CONTEXT_ACTION,
  PURCHASE_REPAIR_PRODUCTS_ACTION,
} from "@cubby/schemas/import-run-agent";
import {
  REPAIR_EVIDENCE_GUIDANCE,
  repairContextSelection,
  searchRepairProductCandidatesInput,
} from "@cubby/schemas/purchase-agent-services";

import type { McpToolBindings } from "./tools/tool-registration";

/** Both Run discovery and the server dispatch the same Run-bound queries. */
export function purchaseRepairReadBinding(
  binding: McpToolBindings[string],
): McpToolBindings[string] {
  const actions: Record<string, McpToolBindings[string]["actions"][string]> =
    {};
  for (const [name, input] of [
    [PURCHASE_REPAIR_CONTEXT_ACTION, repairContextSelection],
    [PURCHASE_REPAIR_PRODUCTS_ACTION, searchRepairProductCandidatesInput],
  ] as const) {
    const action = binding.actions[name];
    if (
      action?.kind !== "query" ||
      action.spec.destructive ||
      action.spec.openWorld ||
      action.spec.modelBacked
    )
      continue;
    actions[name] = {
      ...action,
      spec: {
        ...action.spec,
        input,
        description:
          name === PURCHASE_REPAIR_CONTEXT_ACTION
            ? "Read the current repair Run’s saved evidence. " +
              REPAIR_EVIDENCE_GUIDANCE
            : "Match receipt items against existing Products and check SKU collisions using this Run’s vendor.",
      },
    };
  }
  return {
    readOnly: true,
    destructive: false,
    openWorld: false,
    actions,
  };
}
