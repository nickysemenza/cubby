import {
  automaticDecisionListInput,
  automaticDecisionListOut,
} from "@cubby/schemas/automatic-decision";
import type { z } from "zod";

import type { Database } from "~/server/db";

/** Legacy Suggestion-table automatic decisions are retired; kernel applies live in AuditLog. */
export async function listAutomaticDecisions(
  _db: Database,
  raw: z.input<typeof automaticDecisionListInput>,
) {
  automaticDecisionListInput.parse(raw);
  return automaticDecisionListOut.parse({
    items: [],
    totalCount: 0,
    nextOffset: null,
  });
}
