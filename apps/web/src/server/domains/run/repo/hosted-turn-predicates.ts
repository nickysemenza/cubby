import { runStatus } from "@cubby/schemas/run-fields";
import { ENDED_RUN_STATUSES } from "@cubby/schemas/run-work-progress";
import { sql, type SQL } from "drizzle-orm";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";

export const PURCHASE_AGENT_TURN_FEATURE = "purchase.agent-turn";

/** An `Ask` still owed: not given up, and queued, sent or of unknown outcome. */
const openAskSql = sql`a."cancelledAt" IS NULL AND a.state IN (${"queued"}, ${"sent"}, ${"unknown"})`;

const ownerId = sql`a.input#>>'{input,runId}'`;
export const hostedTurnOwnerSql = sql`r.id = CASE WHEN pg_input_is_valid(${ownerId}, ${"uuid"}) THEN (${ownerId})::uuid END`;
// Statement-history Asks are hosted by their own Pass, outside Run retirement.
export const openHostedTurnSql = sql`a.feature = ${PURCHASE_AGENT_TURN_FEATURE} AND a.hosted AND ${openAskSql}`;
const openExecution = sql`(r."commitSeq" IS NOT NULL AND r.status = ${runStatus.enum.running}
  AND ${notDeleted("r")} AND r."retiredAt" IS NULL)`;
const sameGeneration = sql`a.input#>>'{input,generation}' = r."dispatchEventId"::text`;
const ended = sql`r.status = ANY(${textArrayParam(ENDED_RUN_STATUSES)})`;
// A member pause closes its Pass and resume dispatches a new generation.
// System pauses with an open Pass can still replay the same turn.
export const currentHostedTurnOwnerSql = sql`${sameGeneration} AND ${notDeleted("r")} AND r."retiredAt" IS NULL
  AND NOT (${ended})
  AND (r.status NOT IN (${runStatus.enum.paused}, ${runStatus.enum.paused_auth}, ${runStatus.enum.paused_offline}) OR ${openExecution})`;
export const obsoleteHostedTurnSql = sql`(NOT coalesce(${currentHostedTurnOwnerSql}, false)
  OR (a.state = ${"unknown"} AND NOT coalesce(a."claimDeadline" > now(), false)
    AND NOT ${openExecution}))`;

// includes-deleted: a deleted Run also retires its hosted turns.
export const hostedTurnRetiringSql = (id: SQL): SQL => sql`EXISTS (
  SELECT FROM (
    SELECT a.id FROM "Ask" a LEFT JOIN "Run" r ON ${hostedTurnOwnerSql}
    WHERE ${openHostedTurnSql} AND ${obsoleteHostedTurnSql}
  ) retiring WHERE retiring.id = ${id})`;

export function hostedTurnRetired(lastError: string | null): boolean {
  return lastError?.includes('"hostedTurnRetired": true') ?? false;
}
