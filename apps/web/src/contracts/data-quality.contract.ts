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
      native: { method: "setDataException" },
      description:
        "Record why a fact is absent or a mismatch is expected. For research that found no public source or could not identify the record, use research_no_public_source or research_not_identifiable on each checked gap, with the sources searched in the note. Include the evidence read time (checkedAt) or an optional batch Run. The research gap waits for new evidence on that record.",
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
        "File an actionable Needs you question for a possible duplicate Product or Vendor found during research. Explain the comparison and include the evidence read time (checkedAt) or an optional batch Run. The member can review a merge or keep the records separate.",
      input: z.strictObject({
        record: anyShortcodeSchema(["product", "vendor"]),
        candidate: anyShortcodeSchema(["product", "vendor"]),
        note: z.string().trim().min(1).max(2000),
        run: runShortcode.optional(),
        checkedAt: z.iso.datetime().optional(),
      }),
      output: z.object({ offered: z.boolean() }),
      invalidates: ["product", "vendor"],
    }),
    clearException: mutation({
      native: { method: "clearDataException" },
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
