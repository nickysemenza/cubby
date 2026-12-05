import { auditEntitySchema } from "@cubby/schemas/audit";
import { WAYFINDING_DOMAINS } from "@cubby/schemas/entity-definitions/definition";
import { z } from "zod";

import { suggestionsSearchSchema } from "~/entity/suggestions/queue/suggestions-search";

// Kept apart from the page: the route's `validateSearch` loads eagerly.

export const wayfindingDomain = z.enum(WAYFINDING_DOMAINS);

/**
 * `/work/handled`: the Suggestions scope keys plus the log's domain and
 * record-kind filters, and `since`, the instant Today's receipts count from.
 */
export const handledSearchSchema = suggestionsSearchSchema.extend({
  domain: wayfindingDomain.optional().catch(undefined),
  entityKind: auditEntitySchema.optional().catch(undefined),
  since: z.iso.datetime().optional().catch(undefined),
});
export type HandledSearch = z.output<typeof handledSearchSchema>;
