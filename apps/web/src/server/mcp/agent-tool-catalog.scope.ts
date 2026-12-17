import { PURCHASE_REPAIR_CONTEXT_ACTION } from "@cubby/schemas/import-run-agent";
import { repairContextSelection } from "@cubby/schemas/purchase-agent-services";

import type { McpToolBindings } from "./tools/tool-registration";

/** Both Run discovery and the server dispatch only this existing action. */
export function purchaseRepairReadBinding(
  binding: McpToolBindings[string],
): McpToolBindings[string] {
  const action = binding.actions[PURCHASE_REPAIR_CONTEXT_ACTION];
  return {
    readOnly: true,
    destructive: false,
    openWorld: false,
    actions:
      action?.kind === "query" &&
      !action.spec.destructive &&
      !action.spec.openWorld &&
      !action.spec.modelBacked
        ? {
            [PURCHASE_REPAIR_CONTEXT_ACTION]: {
              ...action,
              spec: {
                ...action.spec,
                input: repairContextSelection,
                description:
                  "Read the current repair Run’s saved evidence. Follow nextEvidence with evidenceCursor before passing nextAfterPurchase as afterPurchase.",
              },
            },
          }
        : {},
  };
}
