import {
  clearDataExceptionInput,
  dataQuality,
  setDataExceptionInput,
} from "@cubby/schemas/data-quality";
import { anyShortcodeSchema, runShortcode } from "@cubby/schemas/identifiers";
import { z } from "zod";

import { defineContract, mutation } from "~/contracts/define";

/**
 * Explicit negative knowledge on a completeness check of any exceptions-enabled
 * entity (product, vendor, purchase, financialTransaction, expense)
 * (MCP `data_exception`); each write returns the recomputed dataQuality.
 */
export const dataQualityContract = defineContract(
  "dataQuality",
  {
    setException: mutation({
      description:
        "Record why a fact is absent or a mismatch is expected. For research that found no public source or could not identify the record, use research_no_public_source or research_not_identifiable on each checked gap, with the sources searched in the note. Include the assignment's Run for a Member session receipt. The research gap waits for new evidence on that record.",
      input: setDataExceptionInput,
      output: dataQuality,
      invalidates: [
        "product",
        "vendor",
        "purchase",
        "financialTransaction",
        "expense",
      ],
    }),
    reportResearchDuplicate: mutation({
      description:
        "File an actionable Needs you question for a possible duplicate Product or Vendor found during research. Explain the comparison. This records evidence for member review and performs no merge.",
      input: z.strictObject({
        record: anyShortcodeSchema(["product", "vendor"]),
        candidate: anyShortcodeSchema(["product", "vendor"]),
        note: z.string().trim().min(1).max(2000),
        run: runShortcode.optional(),
      }),
      output: z.object({ offered: z.boolean() }),
      invalidates: ["product", "vendor"],
    }),
    clearException: mutation({
      description:
        "Clear exactly one explicit exception; any still-missing fact immediately reappears as a gap.",
      input: clearDataExceptionInput,
      output: dataQuality,
      invalidates: [
        "product",
        "vendor",
        "purchase",
        "financialTransaction",
        "expense",
      ],
    }),
  },
  { exposure: "capability", mcpToolGroup: "data_exception" },
);
