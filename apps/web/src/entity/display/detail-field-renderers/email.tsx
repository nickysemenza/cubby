import { fieldValueOf } from "@cubby/schemas/field-envelope";

import { fieldEnumOptions } from "~/entity/display/enum-field-display";
import { renderOptionCell } from "~/entity/display/enum-field-display";
import { NoneValue } from "~/ui/primitives/none-value";

import type { EntityDetailFieldRenderers } from "./index";

/**
 * The status alone: who settles it, what it waits on, its Run and its reason
 * are prose, drawn by the "Review and import" report.
 */
export const emailDetailFields = {
  "email-import-outcome": (email, queryClient) => {
    const outcome =
      fieldValueOf(email.fields.importOutcomeDetail)?.outcome ??
      fieldValueOf(email.fields.importOutcome);
    return {
      value: outcome ? (
        renderOptionCell(
          outcome,
          fieldEnumOptions(queryClient, "email", "importOutcome"),
        )
      ) : (
        <NoneValue />
      ),
    };
  },
} satisfies EntityDetailFieldRenderers<"email">;
