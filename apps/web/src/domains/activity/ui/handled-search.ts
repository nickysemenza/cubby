import { auditEntitySchema } from "@cubby/schemas/audit";
import { WAYFINDING_DOMAINS } from "@cubby/schemas/entity-definitions/definition-constants";
import { shortcodeEntities } from "@cubby/schemas/entity-roster";
import { ORDER_SCOPES } from "@cubby/schemas/values/filter";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { z } from "zod";

// Kept apart from the page: the route's `validateSearch` loads eagerly.

export const wayfindingDomain = z.enum(WAYFINDING_DOMAINS);
const shortcodeEntity = z.enum(shortcodeEntities);

/** `<entityKind>:<SHORTCODE>` as its parts, or null when malformed. */
export function parseRecordParam(value: string | undefined) {
  const [kind, code, extra] = value?.split(":") ?? [];
  if (!code || extra !== undefined) return null;
  const entity = shortcodeEntity.safeParse(kind).data;
  const parsed = parseShortcode(code);
  return entity && parsed?.type === entity
    ? { entity, code: parsed.shortcode }
    : null;
}

/**
 * `/work/handled`: who changed what, scoped by orders (`mine`/`everyone`),
 * domain, record kind, one record, and `since`, the instant Today's receipts
 * count from.
 */
export const handledSearchSchema = z.object({
  /** `automatic` (or the legacy `applied_automatically`) shows Cubby's changes. */
  status: z
    .enum(["applied_automatically", "automatic"])
    .transform(() => "automatic" as const)
    .optional()
    .catch(undefined),
  /** Whose orders to include; omitted opens on `mine`. */
  orders: z.enum(ORDER_SCOPES).optional().catch(undefined),
  /** `<entityKind>:<SHORTCODE>`. */
  record: z
    .string()
    .max(200)
    .refine((value) => parseRecordParam(value) !== null)
    .optional()
    .catch(undefined),
  /** The Sweep this page started, followed in the status line. */
  sweep: z.string().max(40).optional().catch(undefined),
  domain: wayfindingDomain.optional().catch(undefined),
  entityKind: auditEntitySchema.optional().catch(undefined),
  since: z.iso.datetime().optional().catch(undefined),
});
export type HandledSearch = z.output<typeof handledSearchSchema>;
