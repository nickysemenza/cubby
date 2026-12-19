import {
  decisionActorKind,
  decisionChannel,
  decisionKind,
} from "@cubby/schemas/field-provenance";
import { sql, type SQL } from "drizzle-orm";

/** A withdrawn event may carry an order number copied from the old target.
 * Keep it for member review, but never use it as independent evidence.
 * A later member answer replaces the current slot, so probe the indexed history.
 * Older system withdrawals recorded the event without a decision value. */
export const unwithdrawnMailEventSql = (eventId: SQL) => sql`NOT EXISTS (
  SELECT 1 FROM "Decision" withdrawal
  WHERE withdrawal.field LIKE 'link:%'
    AND withdrawal.value->>'eventId' = ${eventId}::text
    AND withdrawal.channel = ${decisionChannel.enum.assignment}
    AND withdrawal.kind = ${decisionKind.enum.none}
    AND withdrawal."actorKind" = ${decisionActorKind.enum.system}
    AND (withdrawal.value->>'withdrawn' = 'true' OR withdrawal.value->>'decision' IS NULL)
)`;
